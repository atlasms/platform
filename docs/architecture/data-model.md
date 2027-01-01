# Domain Data Model

> The logical entity model for Atlas, starting with the **Asset aggregate** — the platform's central
> object. This is a *logical* model: it spans services, each the system of record for its part
> (MAM = metadata, HSM = files, Scheduling = broadcast history, BMS = flow, Logging = change history).
> Physical schemas live in each [service spec](services/); the machine contracts are the
> [event schemas](schemas/) and [OpenAPI stubs](openapi/).
>
> Conventions: ids are **ULIDs**; `xref`/join tables are many-to-many; every row carries `channelId`
> (tenant scope) and is audited ([FR-AUD](../requirements/05-functional-requirements.md#audit)).

## 1. The Asset aggregate

```mermaid
erDiagram
    ASSET ||--o{ ASSET_CLASSIFICATION : ""
    ASSET ||--o{ ASSET_SUBJECT : ""
    ASSET ||--o{ ASSET_TAG : ""
    ASSET ||--o{ ASSET_PERSON : "cast & crew"
    ASSET ||--o{ SHOTLIST_ITEM : ""
    ASSET ||--o{ FILE : "renditions & originals"
    ASSET ||--o{ ASSET_RELATION : "rush / version / derived"
    ASSET }o--|| CATEGORY : "category_id"
    ASSET }o--o| STRUCTURE : "structure_id"
    ASSET_CLASSIFICATION }o--|| CLASSIFICATION : ""
    ASSET_SUBJECT }o--|| SUBJECT : ""
    ASSET_TAG }o--|| TAG : ""
    ASSET_PERSON }o--|| PERSON : ""
    CATEGORY ||--o{ CATEGORY : "parent_id (hierarchy)"
    ASSET ||..o{ SCHEDULE_ITEM : "broadcast history (Scheduling)"
    ASSET ||..o{ WORKFLOW_STEP : "flow history (BMS)"
    ASSET ||..o{ AUDIT_REVISION : "change history (Logging)"
```

Solid lines = MAM-owned; dotted lines = **cross-service read views** (§1.9).

### 1.1 Asset (core) — owned by [MAM](services/mam.md) (relational)

| Field | Type | Notes |
|-------|------|-------|
| `id` | ULID | Identity. A **new media file** ⇒ a **new id** (§1.7), not a metadata edit. |
| `channelId` | ChannelId | Tenant scope. |
| `title` | string | |
| `description` | text | Summary. |
| `textLanguage` | BCP 47 tag? | The language the **title and description are written in** (`fa`, `pt-BR`) — not the one spoken in the media. A media default (§2.7); see §2.7c (EP-45.11). |
| `mediaType` | ref → media-type vocab | The media **kind** — **video, photo, audio, live event, …**; one per asset. Drives the extensible field schema + the expected file set. |
| `categoryId` | ULID → Category | Hierarchical taxonomy (§1.3). |
| `structureId` | ULID → Structure? | Editorial format/genre — animation, drama, news, … (one per asset, §1.3). |
| _classification_ | **many** → Classification (xref) | **One or more content classes** from an operator-managed, updatable list — stored as `AssetClassification`, not a column (§1.3). |
| `state` | enum | `created · processing · ready · approved · rejected · expired` ([MAM lifecycle](services/mam.md#31-asset-lifecycle)). |
| `episodeNo` | integer? | For serialised content. |
| `durationSec` | number | Editorial duration (canonical; technical duration mirrored on files). |
| `allowedBroadcastCount` | integer? | Rights: max airings. Usage is **derived from the media's placement count in schedules** (§3.8) — every placement counts; advisory warning when exceeded. |
| `recommendedBroadcastStart` | date? | **Advisory** editorial window start (distinct from the hard `expiresAt`). |
| `recommendedBroadcastEnd` | date? | Advisory window end. |
| `expiresAt` | date-time? | **Enforced** usable-until → re-review ([review lifecycle](../roadmap/15-review-lifecycle-implementation-plan.md)). |
| `retainUntil` | date-time? | For rejected media: purge time. |
| `version` | integer | The record's REVISION — bumped on every write, the compare-and-set token and the audit revision. (It said "version number within the chain"; the chain is the two links below, and an asset's place in it is read from them.) |
| `replacesId` | ULID? | The prior version this supersedes (media-file change, §1.7). |
| `replacedById` | ULID? | The version that superseded this one — set, the asset takes no further verdict (EP-27.6). |
| `createdBy` | user id | |
| `createdAt` | date-time | |
| `provenance` | map? | Per core field, who or what set it — `{ source: user / technical / ai, by, at, confidence?, jobId? }` (FR-MAM-8, EP-27.5; [mam.md §13u](services/mam.md)). |
| `derived` | map? | Per field, a measured or AI value held BESIDE a field a person owns — never applied over theirs; taken by editing the field, or dismissed. |

Extensible, type/category-specific fields live in **AssetExtended** (document store) keyed by
`assetId` — governed by **FieldSchema** per `mediaType`/category ([FR-MAM-2](../requirements/05-functional-requirements.md#mam)).
Editorial/production fields (`genre`, `supplyType`, `productionGroup`, `productionDate`), `textLanguage` and the
classification/subject/tag/cast defaults are **inherited from the asset's category** (§2.2),
overridable per asset.

### 1.2 Classification axes (they are distinct)

An asset is classified on several independent axes — kept separate so each can be governed and
searched on its own:

| Axis | Entity | Cardinality | Example |
|------|--------|-------------|---------|
| **Media type** | media-type vocab (`mediaType`) | **one** | **video, photo, audio, live event** |
| **Category** | `CATEGORY` (hierarchical) | one | Sports › Football › Highlights |
| **Structure** | `STRUCTURE` | zero/one | animation, drama, news |
| **Classification** | `CLASSIFICATION` (controlled, **operator-updatable**) | **many (xref)** | content classes an operator maintains |
| **Subjects** | `SUBJECT` (controlled) | many (xref) | "Olympics", "Climate" |
| **Tags** | `TAG` (free-form) | many (xref) | ad-hoc keywords |

These are **independent axes**: media type is the *kind* (video/photo/audio/live event), structure
is the *format/genre*, and classification is *content-related* — an asset may carry **several**
classifications drawn from a list operators can extend ([FR-TAX-4](../requirements/05-functional-requirements.md#classification)).

### 1.3 Taxonomy & vocab entities — owned by MAM (relational)

- **Category** — `id, channelId, parentId?, name, path, defaultExpiry?` (hierarchy; `defaultExpiry`
  inherited by descendants + media, [FR-TAX-7](../requirements/05-functional-requirements.md#classification)).
- **Structure** — `id, channelId, name` (animation/drama/news/…); may carry a default file-set /
  workflow hint.
- **Classification** — `id, channelId, label` — a **controlled, operator-updatable** list of
  content classes ([FR-TAX-4](../requirements/05-functional-requirements.md#classification)); an
  asset carries **one or more**.
- **Subject** — `id, channelId, vocabularyId, term` (controlled). **Tag** — `id, channelId, label`.
- Joins: **AssetClassification**(assetId, classificationId), **AssetSubject**(assetId, subjectId),
  **AssetTag**(assetId, tagId).

### 1.4 Cast & crew — `ASSET_PERSON` (join) + `PERSON`

The "casts" xref: people **in front of and behind** the camera, each with a role for this asset.

- **Person** — `id, channelId, name, imageRef?` (minimal PII, [D5](../01-technical-brief.md#9-resolved-decisions)).
- **AssetPerson** — `assetId, personId, roleForAsset, roleClass` where `roleClass ∈ {on-screen,
  crew}` and `roleForAsset` is the specific role: presenter/guest/cast (on-screen) or
  **producer/director/editor/…** (crew). AI face-match may *suggest* on-screen people for confirmation
  ([FR-PPL-5](../requirements/05-functional-requirements.md#people)).

### 1.5 Files {#15-files}

**Every file in the system is a record** carrying its **technical info** and **integrity checksum**.
Machine contract: [`file.schema.json`](schemas/file.schema.json).

**Cardinality (normative).** A **file belongs to exactly one asset** and is **never shared** between
assets; an **asset has many files** (original, broadcast/hi-res, proxy/low-res, thumbnail, …). The link
is a plain `assetId` FK on the file — **not** a many-to-many join. Uniqueness is
`(assetId, kind, variant)`, so an asset can hold several files of one kind when they're genuinely
distinct (subtitle languages, numbered thumbnails). The expected set **varies by category / BMS
settings** ([FR-MTS-7](../requirements/05-functional-requirements.md#transcode)).

| Field | Type | Notes |
|-------|------|-------|
| `id` | ULID | |
| `channelId` | ChannelId | |
| `assetId` | ULID → Asset | **exactly one**; exclusive |
| `kind` | enum | `original · broadcast · proxy · thumbnail · vtt-filmstrip · hover-preview` |
| `variant` | string? | disambiguates same-kind files (subtitle language, thumbnail index) |
| `storage.path` / `.targetId` | string | HSM-resolved location |
| `storage.tier` | enum | `online · near-line · offline` |
| `storage.status` | enum | `available · restoring · missing · quarantined` (quarantined on checksum mismatch) |
| `checksum` | {algorithm, value} | **system-generated on placement**, re-verified by integrity sweeps |
| `lastVerifiedAt` | date-time? | when a sweep last read the bytes back where they are now, and they matched; absent: not yet |
| `sizeBytes` | integer | |
| `technical` | object | container, video/audio codec, duration, width/height, aspect, frame rate, audio channels, bitrate (ffprobe-derived, additive). MAM's mirror carries `durationSec`, `fileType` and `frameRate` (EP-26.4: MTS-measured, unrounded; the editing proxy's frame grid) at the top level |
| `provenance` | object | `producedBy` (ingest/transcode/editor/import), `jobId`, `profile` |
| `createdAt` / `deletedAt?` | date-time | row retained after purge for audit |

**Ownership split.** [HSM](services/hsm.md) is the **system of record** for `storage.*`, `checksum`,
and verification (it is the only component that touches bytes); [MAM](services/mam.md) references the
**logical set** per asset and serves it in the asset's Files tab. Technical info is captured at
production time (RIM probe on ingest, MTS on transcode) and stored with the file.

**Originals vs rushes.** The camera/recorder material an item was made *from* is modelled as
**separate assets** linked by [`ASSET_RELATION`](#18-rush--original--other-relations--asset_relation) —
not as extra files on this asset. A `kind=original` file is *this* asset's own source file.

### 1.6 Shot list — `SHOTLIST_ITEM` — owned by MAM

`id, assetId, startTc, endTc, thumbnailRef?, description` — an ordered list of notable segments
([FR-MAM-3](../requirements/05-functional-requirements.md#mam)). Timecodes reference the asset's
timeline; `thumbnailRef` points at a filmstrip frame.

As built (EP-27.3, [mam.md §13v](services/mam.md)): `startMs`/`endMs`, millisecond OFFSETS into the
media's timeline rather than SMPTE strings — exact whatever the frame rate, and the media need not
have one yet; Studio renders them as `HH:MM:SS.mmm`. The list is replaced whole and every change is a
revision of the asset. The filmstrip rendition exists (EP-29.4); wiring `thumbnailRef` to a filmstrip
cell is the remaining step.

### 1.7 Versions (media-file changes) vs. metadata edits

Two different mechanisms — **do not conflate**:

- **Version** = a **new media file** supersedes the old → **a new Asset `id`** with metadata cloned,
  linked by `replacesId` (prev) and discoverable as the next version (the asset whose
  `replacesId = this.id`). Emits `asset.replaced(oldId,newId)`. This is the "Versions" tab
  (prev/next). As built (EP-27.6, [mam.md §13t](services/mam.md)): the new media arrives as its own
  asset and `POST /assets/{id}/versions` links it; the old one takes `replacedById`, keeps its state
  and takes no further verdict; Scheduling carries the old asset's rights windows and WARNS on reels
  still naming it — it does not swap the references (decided 2026-11-06).
- **Metadata edit** = a field change on the **same** `id` → recorded as a **revision** in the
  [change-history/diff](services/logging-analytics.md#64-change-history--diff-read-model) (FR-AUD),
  **not** a new version.

### 1.8 Rush / original & other relations — `ASSET_RELATION`

`assetId, relatedAssetId, relationType` where `relationType ∈ {rush, source-original, derived-from,
part-of, related}`. The **Rush / Original** tab lists the raw camera/recorder assets used to make this
item (`rush`/`source-original`); relations are directional and auditable.

### 1.9 Cross-service read views (dotted edges)

Assembled by the [asset editor](studio-frontend.md#2-panels-view-containers--their-views), not stored on the asset:

| Tab / view | Source (system of record) | Shape |
|------------|---------------------------|-------|
| **Flow** | [BMS](services/bms.md) `WorkflowInstance` + `StepHistory` + `HumanTask` | who assigned to whom, which task, what the assignee did, when |
| **Broadcast history** | [Scheduling](services/scheduling.md) `ScheduleItem` where `assetId` matches | each past/scheduled airing (channel, date/time); usage count vs `allowedBroadcastCount` |
| **Change history / diff** | [Logging](services/logging-analytics.md#64-change-history--diff-read-model) `AUDIT_REVISION` | git-style field-level diffs of metadata edits |

`allowedBroadcastCount` is **enforced at scheduling** (Scheduling warns/blocks when past+scheduled
airings would exceed it) — a rights guard alongside the approved-and-not-expired guard.

### 1.10 Edit projects — `EditProject` (owned by MAM) {#110-edit-projects--editproject-owned-by-mam}

The [media editor](services/media-editor.md)'s durable artifact — an **edit decision list** over one
asset's renditions, not a new mechanism. `id, channelId, sourceAssetId, mediaKind (video/audio/photo),
state (draft→rendering→rendered/failed), timeline{ clips[]: {renditionRef, inSec, outSec, transitionIn?,
filters[]} }, outputProfile?, renderJobId?, outputAssetId?, targetAssetId?, renderRequestedBy?,
failure?, versionRefused?` in MAM's **document store** beside `AssetExtended`.

**Non-destructive:** clips reference a file of the source by kind (`renditionRef`) + in/out; a
**render** produces a **new asset** — its id (`outputAssetId`) minted at the request, the rendered
file its `original` — standing alone or made the next
[version](#17-versions-media-file-changes-vs-metadata-edits) of `targetAssetId`, via
`editor.render.requested → MTS → transcode.completed` ([media-editor.md §5.1](services/media-editor.md#51-the-render-as-decided-in-building-it-ep-266--ep-267)). The timeline is
re-openable; the rendered file is derived from it. Participates in the normal audit/diff history.

## 2. The Category aggregate

Categories are a **folder-like tree** that organizes assets into **channel departments, programs,
seasons, …**. Their defining trait is **inheritance**: a category **inherits settings/metadata from
its parent**, and **media inherits from its category** — so defaults set high in the tree flow down to
every asset, overridable at each level. This generalizes the category-default-expiry
([FR-TAX-7](../requirements/05-functional-requirements.md#classification)) into a full settings model.

```mermaid
erDiagram
    CATEGORY ||--o{ CATEGORY : "parent_id (tree)"
    CATEGORY ||--o{ CATEGORY_SUBJECT : "default subjects"
    CATEGORY ||--o{ CATEGORY_TAG : "default tags"
    CATEGORY ||--o{ CATEGORY_CLASSIFICATION : "default classes"
    CATEGORY ||--o{ CATEGORY_PERSON : "default cast & crew"
    CATEGORY ||--o| CATEGORY_WEB : "web publishing profile"
    CATEGORY ||--o{ ASSET : "assets inherit defaults"
```

### 2.1 Category (core) — owned by [MAM](services/mam.md) (relational)

| Group | Fields |
|-------|--------|
| **Identity / hierarchy** | `id`, `channelId`, `parentId?`, `path` (materialized), `title` |
| **Organizational** | `kind` (**department → program → season → …**) — the node's role in the tree |
| **Inheritable media defaults** | `structureId?`, `genre?`, `supplyType?`, `productionGroup?`, `productionDate?`, `textLanguage?`, + xref defaults: **subjects**, **classifications**, **tags**, **cast & crew** (people + role) |
| **Inheritable policies** | `keepDuration?` (**online-retention after use** → HSM demotes to near-line/offline; null = keep online **indefinitely**, §2.5); `reviewNeeded` (bool — media here requires approval); `mediaAddable` (bool — may media be added **directly** here) |
| **EPG** | `showInEpg` (bool), `epgTitle`, `epgDescription` |
| **Web/platform profile** | see §2.4 (`CATEGORY_WEB`) |
| **Audit** | `createdBy`, `createdAt` |

Xref joins mirror the asset's: **CategorySubject**, **CategoryTag**, **CategoryClassification**,
**CategoryPerson** (personId + role). `kind`, `mediaAddable`, and the EPG/web fields are
**category-level** (not inherited onto media); the rest are inherited (§2.2).

**Multi-level, multi-purpose tree.** A branch is typically **department → program → season**
(department optional), but nests **arbitrarily deep — up to ~20 levels**. `mediaAddable` is normally
**false on the organizational (ancestor) nodes** — media is added at the leaf/season level, not to a
department or program directly.

### 2.2 Inheritance model

Inheritance is **live per-field**, resolved through two cascades: **category ← ancestor categories**,
then **media ← its category**.

- **Resolution:** for any inheritable field, walk **up** the tree; the **nearest ancestor** that
  defines a value is the **effective** value — **unless the child category or the individual asset
  overrides it locally** (like CSS inheritance). Media shows the effective inherited value with an
  "inherited" indicator until overridden. Editing a category's value therefore **propagates** to every
  descendant/asset that hasn't overridden it.
- **Per-role cast inheritance.** Cast & crew inherit **per role**, not as a whole list: an asset
  inherits each role's default and may **override individual roles**. E.g. a program category sets a
  single **producer** (all episodes inherit it), while the **director** is overridden on each episode —
  effective cast = category role-defaults **merged with** the asset's per-role overrides (asset wins per role).
- **Policies** (`reviewNeeded`, `mediaAddable`) are likewise resolved live — `reviewNeeded` gates the
  [approval requirement](../requirements/05-functional-requirements.md#approval) for media in the category.
- **Exception — approval expiry.** The [review-lifecycle](../roadmap/15-review-lifecycle-implementation-plan.md#2-model-recap)
  `expiresAt` is **snapshotted at approval time** (not live), deliberately, so a later category edit
  never mass-re-expires already-approved media. That is a separate `defaultExpiry`
  ([FR-TAX-7](../requirements/05-functional-requirements.md#classification)) from `keepDuration` (§2.5).

### 2.3 EPG fields

`showInEpg` + `epgTitle` / `epgDescription` supply the **EPG export** ([Integration/Feeds](services/integration-feeds.md),
[FR-INT-3](../requirements/05-functional-requirements.md#integration)) — a program/season category's
titles drive its EPG entries; assets/schedule items refine per airing.

**As built (EP-37.2):** the three are category **policies** (§2.7) — set on a category, resolved
nearest-wins down the chain like `reviewNeeded`, never copied down, reset with `inherit`, and shown
by `GET /categories/{id}/inherited`. `showInEpg: false` is a value: a filler subtree under a
programme that shows may say *hide*. `epgTitle` is 1–200 characters and `epgDescription` 1–2000,
both trimmed. A chain that says nothing leaves the EPG builder (EP-37.8) to its own default — the
airing's title — and Studio edits them in the category editor's EPG section.

### 2.4 Web / platform publishing profile — `CATEGORY_WEB`

A category defines how its media publishes to the **website / other platforms** (driven by
[Integration/Feeds](services/integration-feeds.md), [FR-INT-5](../requirements/05-functional-requirements.md#integration)):

| Field | Meaning |
|-------|---------|
| `webState` | default web state of media — `published` / `unpublished` |
| `sendTrigger` | when media is pushed to web — `on-approval` / `on-broadcast` / `manual` |
| `webKeepDuration` | how long media stays published on the web |
| `publishStart` / `publishEnd` | web publish window |
| `webCategory` | the target category on the website/platform |
| `webTitle` / `webSummary` / `webDescription` | web-facing metadata (defaults; media may override) |
| `featured` | bool — feature this content on the platform |

Media inherit this profile; the actual per-asset web publish state + timing is tracked when the
trigger fires and reported back via delivery receipts (Integration/Feeds).

**As built (EP-37.3):** the profile is ten category **policies** (§2.7) on the category itself, not
a side table: `webState`, `sendTrigger`, `webKeepDuration`, `publishStart`, `publishEnd`,
`webCategory`, `webTitle`, `webSummary`, `webDescription`, `featured` — and, since EP-37.10,
`webTarget`, the key of the site in Integration's registry the category publishes to. Each is resolved on its own,
nearest-wins down the chain, so a season may change only its trigger and keep the programme's
window. `GET /categories/{id}/inherited` and `GET /assets/{id}/inherited` report the resolved
profile with each field's origin, and `inherit` resets a field. `featured: false` is a value.
Bounds: `webKeepDuration` is an ISO-8601 duration, the window's ends are instants with a zone, and
`webCategory`/`webTitle` are 1–200 characters, `webSummary` 1–500, `webDescription` 1–5000, all
trimmed. A node that sets both ends must close its window after it opens, which is checked on the
node as it will be after an update, so moving one end past the other is refused too. Ends set at
different levels are not judged against each other: the connector (EP-37.10) reads the resolved
pair, and an empty window publishes nothing. Studio edits the profile in the category editor's
*Web publishing* section. Overrides of the web metadata belong to the SCHEDULE ITEM, not the asset
(decided 2026-12-20: one item may air under different titles in different schedules) — Scheduling's
`webTitle`/`webSummary`/`webDescription` (integration-feeds §13.19).

### 2.5 Cross-domain wiring

| Category setting | Drives |
|------------------|--------|
| `reviewNeeded` | whether media here needs manual approval ([Review lifecycle](../roadmap/15-review-lifecycle-implementation-plan.md)) |
| `keepDuration` | **online-retention after use** → [HSM](services/hsm.md) demotes media from **online** to near-line/offline once used up (e.g. after its [`allowedBroadcastCount`](#11-asset-core--owned-by-mam-relational) airings) or after the duration elapses post-use; **null = keep online indefinitely**. Not a deletion, not the usable-until expiry. |
| `defaultExpiry` (FR-TAX-7) | media **usable-until** → re-review ([Review lifecycle](../roadmap/15-review-lifecycle-implementation-plan.md)) — distinct from `keepDuration` |
| `mediaAddable` | gate on adding media **directly** to this node (usually false above the leaf level) |
| EPG + web fields | [Integration/Feeds](services/integration-feeds.md) EPG + web/social publishing |
| default metadata (structure/subjects/classification/tags/cast/…) | live-inherited values on media (§2.2) |

> **Three orthogonal time/usage knobs** — keep them distinct: `allowedBroadcastCount` (how many
> airings), `keepDuration` (how long **online** after use → HSM tier), and `expiresAt`/`defaultExpiry`
> (usable-until → re-review). A clip may be usable for 3 airings, kept online 30 days after the last,
> then near-lined — while still being *approved and usable* until its separate expiry.

### 2.6 As built — the tree, its keys and its paths (#260, the first EP-28 story)

The first slice is the **tree itself**; inheritance (§2.2), the xref defaults and the EPG/web
profile follow in EP-28. Decided with the product owner:

- **A category is a hierarchical vocabulary term** ([configuration §2.3](configuration-and-reference-data.md#23-tier-2--vocabularies-pure-data))
  with the aggregate's own fields: stable `id`; a **`key`** slug (`^[a-z0-9][a-z0-9-]*$`, ≤ 64);
  i18n **`labels`** (renaming never changes anything else); `parentId`; **`path`**; `kind`
  (department / program / season / … — a free word, not an enum: code never branches on it);
  `sortOrder`; `mediaAddable` (default true); `deprecatedAt`; `version` for compare-and-set.
- **The materialized `path` is built from KEYS**: `/sports/football/highlights/` — the parent's path
  plus the node's key and a trailing slash, so `/sports/` is a prefix of everything under Sports and
  never of `/sportsnight/`. Readable in grants (`categoryPaths`), field schemas, logs and audit.
  The **key is immutable** once created: a path changes only when the node or an ancestor MOVES.
  A key is unique among its siblings, so a path is unique per channel. At most **20** levels.
- **Moving is an audited operation**: `POST /categories/{id}/move` with the new parent (or none) and
  the node's `version`. It rewrites the node's and every descendant's `parentId`/`path` in **one
  transaction**, each a revision with its own `audit.recorded` delta, plus one
  `taxonomy.updated` (`moved`). A node cannot move under itself or its descendants, nor onto a
  sibling key already taken there, nor past 20 levels. **Grants follow the position**: a grant on
  `/sports/` stops covering a subtree moved to `/archive/`, and one on `/archive/` starts to — the
  authorizer of the move must hold `taxonomy:admin` over BOTH the old and the new position, and
  Studio says so before the move is confirmed.
- **Deprecate, never delete.** A deprecated category — and the branch below it — disappears from
  pickers, from the reference snapshot and from the default listing, and refuses new media and new
  children; every existing reference keeps resolving. The descendants keep their own state (nothing
  is rewritten), so restoring the node restores the branch.
- **An asset's `categoryId` is validated on write** — it must name a live (not deprecated)
  category of the asset's channel whose `mediaAddable` is true — and **resolved for
  authorization**: MAM evaluates a category-scoped grant against the category's `path`, looked up
  at the time of the check. (Before #260 the raw `categoryId` was passed as the path, so a grant
  scoped to `/news/` matched no real asset.) An asset whose category no longer exists has no path,
  and a category-scoped grant does not reach it — fail closed.

### 2.7 As built — live inheritance (EP-28.2)

§2.2, for the scalar fields; the lists (subjects, classifications, tags, cast) are EP-28.4/28.5.
Decided with the product owner: inheritance is **live per field**, and when the lists arrive an
asset's own list **replaces** the category's, the same rule as every scalar here.

- **Media defaults** — `structureId`, `genre`, `supplyType`, `productionGroup`, `productionDate`,
  `textLanguage` (EP-45.11).
  A category SETS any of them in `defaults`; an asset sets them as its own fields. For each, the
  NEAREST level that sets a value wins: the asset, then its category, then up the chain to the
  root. Nothing is copied down — the value is resolved when it is read — so editing a category's
  default is at once the value of every descendant and every asset that has not set its own, with
  no write to any of them. Absent everywhere, the field is simply unset.
- **Policies** — `reviewNeeded` (bool), `keepDuration` (an ISO-8601 duration), `defaultExpiry` (an
  instant, or an ISO-8601 duration counted from approval), the EPG fields `showInEpg`,
  `epgTitle`, `epgDescription` (§2.3, EP-37.2), and the web publishing profile (§2.4, EP-37.3) —
  are set on categories only and resolved
  the same way for the media below. `false` is a value: a season may say *no review* under a
  department that says *review*. **`reviewNeeded: false` approves on ready** (EP-28.7, decided with
  the product owner): media whose chain says `false` is approved by MAM itself as it becomes ready —
  a second commit after `ready`, the envelope's actor a service, `asset.approved` with `approver:
  mam` and `automatic: true`, the default expiry snapshotted as for any approval. Only an explicit
  `false` does it; a chain that says nothing (or `true`) waits for a person. `keepDuration` is
  carried and resolved, and **handed to HSM** (EP-28.7, decided 2026-12-10): `asset.approved`
  carries the asset's `keepDuration` as its chain resolves it at approval, absent when none sets
  one. HSM's tier policies act on it (EP-36.3, hsm.md §13d).
- **`defaultExpiry` is SNAPSHOTTED** at approval, as §2.2 requires: media approved without an
  expiry of its own (and none given in the approval) receives `expiresAt` from its chain's
  `defaultExpiry` — a duration is added to the approval instant on the calendar for years and
  months, clamped to the month's end (31 Jan + P1M is 28/29 Feb) — and `expirySource: category`,
  which `asset.expired` then reports. A later edit to the default changes no approved asset.
- **Reading it**: `GET /assets/{id}/inherited` and `GET /categories/{id}/inherited` answer, for each
  field the asset or node does NOT set itself, the value and the category it comes from (id and
  path). The asset record carries only what the asset sets.
- **Overriding and resetting**: an asset's own value is the override; `PATCH /assets/{id}` with
  `inherit: [field]` removes it so the category's shows through again — a revision like any other.
  A category's `defaults` MERGE on update (a field given is set, the rest kept) and its `inherit`
  takes a default or a policy off the node. Setting and inheriting one field in one request is a 422.
- **Who may**: on a category, `defaults` and `policies` are their own field groups beside `core`
  (authorization-model.md §4); taking a value away needs the same group as setting it. On an asset,
  `genre` is `taxonomy` (structure is "format/genre", §1.1) and the production fields are `core`.
- **What judges effective values**: the mandatory-metadata gate — a field a category supplies is
  present, so requiring `genre` of a drama season does not make every episode type it again.
  Search does not index inherited values yet: that is EP-28.6's decision (resolve at query time, or
  project effective values and re-project a subtree on `taxonomy.updated`).

### 2.7a As built — list defaults (EP-28.4)

The xref defaults of §2.1, for subjects, classifications and tags (cast is EP-28.5). An asset carries
`subjectIds` and `classificationIds` — lists of TERM ids of the `subject` and `classification`
vocabularies (§2.8), at most 50, distinct, each a live term when written. A category's `defaults`
may set the same two lists and `tags`, a list of tag LABELS (cleaned and de-duplicated as a tag is
minted). Resolution is §2.7's, nearest level wins, with the rule decided with the product owner:
**an asset's own list REPLACES the category's, whole** — never merged. So a list ABSENT from the
asset inherits, and a list PRESENT, even empty, is the asset's own choice; `inherit: ['subjectIds']`
hands it back. Tags are the asset's own resource (`PUT /assets/{id}/tags`), so for them "none of
its own" means "no tags": an untagged asset reads the category's tags as inherited, a tagged one
does not. A category in Studio inherits a list by leaving it empty. Search over inherited values is
EP-28.6.

### 2.9 As built — faceted search over effective values (EP-28.6)

FR-TAX-5/6, with the product owner's decision: **project, don't resolve at query time.** Each
asset's EFFECTIVE values — §2.7's inheritance applied — are written to `asset_facets`, one row
per (facet, value), replaced whole in the transaction of every asset write (read before it, like
the search terms). The facets: `category` (the asset's category AND every category above it, so a
node matches its subtree), `mediaType`, `state`, `structure`, `genre`, `supply-type`,
`production-group`, `subject`, `classification`, `tag` (folded; the asset's own tags, or else its
category's), and `person` (everyone in the effective cast — its own entries and every role it
inherits; FR-PPL-4). A category write changes facets no asset write touches, so MAM consumes its own
`taxonomy.updated` (durable, retried) and re-projects that category's subtree in batches —
idempotent by construction, a projection being a function of what is stored when it runs; a
category edit is therefore findable as soon as that consumer has run, not in the same commit.
`POST /search` (the contract's advanced search): AND across facets, OR within one, `q` narrowing
by the free-text index; every hit authorized per asset, and the counts are over the returned page
only, so they disclose nothing the caller may not read. `POST /search/reindex` rebuilds the facets
with the terms — run it once after upgrading, since assets written before this have none.
### 2.7b As built — people and cast (EP-28.5)

§1.4, with one decision of the product owner's: **a role's class is the ROLE's** — a `cast-role`
term carries `roleClass` (`on-screen` | `crew`, a Tier-0 `$def`), required there and refused on any
other vocabulary; an assignment names only a person and a role. A **person** is a name and an
optional image reference — nothing else (D5, FR-PPL-2; a request carrying anything more is a 422) —
in a channel's register (`/people`, `people:read` / `people:admin`, compare-and-set, deprecate never
delete, audited as `person`, `person.created` on the bus). An asset's **`cast`** is a list of
`{ personId, roleId }` (the `cast` field group; at most 100; a person may hold several roles),
each naming a live person of the channel and a live `cast-role` term. A category's `defaults.cast`
gives roles their people, and inheritance is **per role** (FR-TAX-9a): a role the asset names
replaces the category's people for that role, every other role is inherited from the nearest
category that names it; `inherit: ['cast']` gives every role back. The old `POST
/assets/{id}/people` stub is gone — cast is written with the asset. Starter roles: Viewer and
Editor read the register (`people:read`), the Librarian keeps it (`people:admin`). Not yet: search
by person (EP-28.6), AI face-match suggestions (FR-PPL-5), image upload.

### 2.7c As built — the language of a text (EP-45.11)

A screen reader pronounces a text by the rules of the language it is told. Until a title could say
which one it is in, a Persian title in an English Studio was read as if it were English (WCAG 3.1.2).

**`textLanguage`** is the language the title and the description are **written in**, as a BCP 47 tag.
It is not the language spoken in the media, which is a property of an audio track. The nearest level
that says it wins:

1. the asset's own `textLanguage`;
2. its category's default, then the categories above it — live, like every media default (§2.7);
3. the channel's `content.language` setting ([iam.md §13c](services/iam.md));
4. otherwise nothing is claimed, as before.

- MAM answers 1 and 2 (`GET /assets/{id}/inherited`). It does not know 3: the channel's language is
  about everything its people write, not only media, so it is a setting, and the reader adds it.
- MAM refuses what is not a language tag (422). `English` is not one; `en` is.
- It is in the field group `core`, as the title is, and a new version of an asset keeps it.
- An inbound feed can map it ([integration-feeds.md §6.2](services/integration-feeds.md)).
- A story, a rundown, a comment and a schedule slot have no language of their own and take the
  channel's. A wire item has one already (`language`), from its feed.

### 2.8 As built — controlled vocabularies (EP-28.3)

[Configuration §2.3](configuration-and-reference-data.md#23-tier-2--vocabularies-pure-data), for the
flat vocabularies: `structure`, `genre`, `supply-type`, `production-group`, `classification`,
`subject`, `cast-role` (the set is Tier 0; categories and tags have their own resources). One table,
`vocabulary_terms`, a key unique per (channel, vocabulary). A term is the shared shape — stable `id`,
permanent `key`, mutable i18n `labels`, `sortOrder`, `description`, `colour`, `external` ids — with
`version` for compare-and-set.

- **Decided with the product owner: the media-default fields hold TERM ids.** `structureId`,
  `genre`, `supplyType` and `productionGroup` — on an asset and in a category's `defaults` — must
  name a live term of their vocabulary in the channel when written: free text is a 422, as is
  another vocabulary's or channel's term. A value is checked when it is WRITTEN or changed; one
  already stored is left alone, so an edit to the title never trips over an old value. Renaming a
  term rewrites nothing (rule 1).
- **Deprecate, never delete** (rule 2): a deprecated term leaves the pickers and the reference
  snapshot, still resolves (`GET …/{termId}`), and is refused for a new write; restoring brings it
  back.
- **Merge** (rule 3): `POST /vocabularies/{v}/{termId}/merge { into, version }` deprecates the term
  with `replacedById` — ONE write, one `taxonomy.updated` (`merged`) and one `audit.recorded`; no
  asset is rewritten. A write naming the merged term is refused with the survivor's key and id. A
  merged term cannot be restored.
- **Who may**: `taxonomy:read` to read, `taxonomy:admin` in the CHANNEL to write — checked with no
  category path, so a grant narrowed to a subtree cannot edit a channel-wide vocabulary. Every write
  is a revision (`vocabulary-term`), its history read under `taxonomy:read`.
- The reference snapshot carries each vocabulary's live terms beside `tag` and `category`.
- Not yet: the `usageCount` and the zero-reference hard delete (rule 2's exception); the asset's
  LIST fields that classifications, subjects and cast roles feed (EP-28.4/28.5).

## 3. The Schedule aggregate

A channel's schedule is a **reel**: an ordered sequence of items across a **broadcast day**, each with
a `start` and `duration`, the next beginning where the previous ends. Items **must not overlap**; gaps
are discouraged but tolerated. Some items are **fixed** (time-locked anchors).

```mermaid
erDiagram
    SCHEDULE ||--o{ SCHEDULE_ITEM : "reel (ordered)"
    SCHEDULE_ITEM ||--o{ SCHEDULE_ITEM : "live sub-schedule (parent_item_id)"
    SCHEDULE_ITEM }o--o| ASSET : "media_id (whole or in/out)"
    SCHEDULE_ITEM }o--o| CATEGORY : "category_id"
```

### 3.1 Schedule (header) — owned by [Scheduling](services/scheduling.md) (relational)

`id, channelId, broadcastDate, state (draft/validated/sending/sent/failed)`. Scoped per **channel +
broadcast day** (a channel-local day boundary, e.g. 06:00→06:00, not necessarily midnight).

### 3.2 ScheduleItem

| Field | Type | Notes |
|-------|------|-------|
| `id` | ULID | |
| `scheduleId` | ULID → Schedule | |
| `parentItemId` | ULID? → ScheduleItem | set for items **inside a live item's sub-schedule** (§3.5) |
| `seq` | integer | order within the reel/sub-reel |
| `start` | datetime | materialized (§3.6); locked when `fixed` |
| `duration` | interval | |
| `fixed` | bool | **time-locked anchor** — its `start` cannot shift (§3.4) |
| `itemType` | enum | `media · live · title · filler · break · …` |
| `mediaId` | ULID? → Asset | the media to play; **null for `live`** |
| `mediaIn` / `mediaOut` | timecode? | **part of media** — in/out applied by playout (§3.3) |
| `mediaTitle` | string? | defaults from the media's title; **overridable** for on-air display |
| `categoryId` | ULID? → Category | |
| `categoryTitle` | string? | defaults from the category; **overridable** |
| `episode` | integer? | |
| `description` | text | **control-room notes** |
| `repeat` | bool | this airing is a **repeat / rebroadcast** of a past item |
| `featured` | bool | mark as important for the control room |

### 3.3 Partial media (in/out)

An item may play **part** of its media: `mediaIn`/`mediaOut` timecodes define the sub-clip; the
**playout software applies them**. `duration` follows `mediaOut − mediaIn` (or is set explicitly for
`live`/`title`/etc.).

### 3.4 The reel & the `fixed` anchor

- **Intended shape:** ordered by `start`; `item[i+1].start ≥ item[i].start + item[i].duration` (no
  overlap). A **gap** is `>`.
- **Where it's enforced — the client.** The **schedule editor** maintains the reel: it **prevents the
  user from saving overlaps** and **flags gaps** (gaps are never hard-blocked — they're legitimate).
  The **backend does not hard-block either**: it persists the rows it is given and keeps the write path
  thin ([FR-SCH-9](../requirements/05-functional-requirements.md#scheduling)). Validation is available
  as an **explicit, on-demand** call, not a per-write gate (§3.6).
- **Flow:** non-fixed items **reflow** — changing an earlier item's duration shifts the `start` of the
  following non-fixed items to keep the reel tight. This is **editor behavior**; the backend stores the
  resulting `start`s.
- **Anchors:** a **`fixed`** item's `start` is locked (e.g. a title at 10:00 sharp). Reflow happens
  only **between anchors**, so an anchor **bounds the recompute window**; an edit that would push a
  preceding item over the next anchor, or open a gap before it, is surfaced to the user.

### 3.5 Live items & sub-schedules

An `itemType = live` item has **no `mediaId`** — it's streamed from the studio — but MAY contain a
**sub-schedule**: child `ScheduleItem`s (`parentItemId` = the live item) that play *within* the live
block, structured exactly like the top-level reel.

**Nesting is exactly one level**: a sub-schedule item may **not** itself be a live item with children
(`parentItemId` is never set on an item that already has children).

### 3.6 Storage & performance (recommended)

The reel is stored as **rows with a materialized `start` + `duration` + `seq` + computed `end`** — not
purely as an ordered list of durations. Rationale:

- **Reads are cheap** — "what's on air at T" and range queries hit an index on
  `(channelId, broadcastDate, start)` (and a `(start, end)` range index).
- **The write path stays thin** — the backend does **no per-write overlap/gap validation** (§3.4); it
  persists the `start`s the editor computed. Reflow is bounded client-side by fixed anchors, so even a
  ~20-hour reel recalculates a small window.
- **Validation is explicit** — a **`POST /schedules/{id}/validate`** call (and the pre-flight before
  send-to-air) reports gaps/overlaps/availability **on demand**, so the cost is paid once when it
  matters rather than on every keystroke or save.
- The alternative (store only `duration` + order, derive `start`) makes inserts trivial but every
  time-query a scan — worse for the control-room read patterns. The materialized hybrid is the better
  trade for broadcast.

### 3.7 Operations: copy / duplicate & overwrite

A **copy** operation duplicates a **time-range** of items (or a whole day) into another date at a
**target offset** — e.g. copy `17:00–20:00` of day A to `06:00–09:00` of day B — with a choice to
**merge** into or **overwrite** the destination range. Fixed anchors and category/media title overrides
travel with the copy; media references are reused (a repeat, so it counts against
[`allowedBroadcastCount`](#11-asset-core--owned-by-mam-relational)).

### 3.8 Cross-domain wiring

| Schedule concept | Drives |
|------------------|--------|
| `mediaId` (approved & not expired) | the **air guard** at send-to-air ([FR-SCH-3](../requirements/05-functional-requirements.md#scheduling), [review lifecycle](../roadmap/15-review-lifecycle-implementation-plan.md)); past items = an asset's **broadcast history** |
| media **use count in schedules** | rights: the airings used against [`allowedBroadcastCount`](#11-asset-core--owned-by-mam-relational) are **derived from how many times the media is placed in schedules** — every placement counts. `repeat` is an **informational flag** for the control room, not the counting mechanism ([FR-SCH-8](../requirements/05-functional-requirements.md#scheduling)). |
| send-to-air | HSM copies hi-res + exports the **MCRList** playlist; `mediaIn/Out` honored by playout |
| `fixed`, gaps, overlaps | validation ([FR-SCH-2](../requirements/05-functional-requirements.md#scheduling)) |

## 4. The Identity aggregate

Owned by [IAM](services/iam.md). The **authorization semantics** (how grants are scoped, compiled and
evaluated) are specified in the **[Authorization Model](authorization-model.md)**; this section is the
entity/field model.

```mermaid
erDiagram
    USER ||--o| CREDENTIAL : "1:1 (hashed)"
    USER ||--o| USER_PREFERENCES : "1:1"
    USER ||--o{ MEMBERSHIP : ""
    MEMBERSHIP }o--|| GROUP : ""
    USER ||--o{ ASSIGNMENT : ""
    GROUP ||--o{ ASSIGNMENT : ""
    ASSIGNMENT }o--o| ROLE : ""
    ASSIGNMENT }o--o| RULE : ""
    ROLE ||--o{ RULE : "bundle"
    USER ||--o{ REFRESH_TOKEN : "sessions"
    USER ||--o{ LOGIN_EVENT : "audit"
```

### 4.1 User

| Field | Type | Notes |
|-------|------|-------|
| `id` | ULID | |
| `username` | string, unique | login handle |
| `name` | string | display / full name |
| `email` | string? | notifications, password reset |
| `state` | enum | `active · disabled · locked · pending` |
| `channelIds` | ChannelId[] | channels the user may see (scope also carried per-grant) |
| `permVersion` | integer | bumped on **any** grant/membership change → fast revocation ([FR-IAM-8](../requirements/05-functional-requirements.md#iam)) |
| `lastPasswordChange` | date-time? | drives password-age policy |
| `mustChangePassword` | bool | forces rotation at next login |
| `failedLoginCount` | integer | lockout counter |
| `lockedUntil` | date-time? | temporary lockout |
| `lastLogin` | date-time? | denormalized from the latest `LOGIN_EVENT` |
| `lastIp` | string? | denormalized (full history in `LOGIN_EVENT`) |
| `mfaEnrolled` | bool | MFA state ([FR-IAM-10](../requirements/05-functional-requirements.md#iam)) |
| `idpProvider` / `idpSubject` | string? | SSO federation identity ([FR-IAM-9](../requirements/05-functional-requirements.md#iam)) |
| `avatarRef` | ref? | optional image |
| `createdAt` / `createdBy` / `updatedAt` / `disabledAt?` | | audit |

### 4.2 Supporting entities

| Entity | Key fields | Notes |
|--------|-----------|-------|
| **Credential** | userId, hash (argon2id), algorithm, updatedAt | separate row; **never** plaintext; absent for pure-SSO users |
| **UserPreferences** | userId, locale, timezone, theme, workspaceLayout | powers per-user theme ([FR-UI-10](../requirements/05-functional-requirements.md#studio)) and workspace persistence ([FR-UI-3](../requirements/05-functional-requirements.md#studio)) |
| **Group** | id, channelId?, name, description | |
| **Membership** | userId, groupId | a user is in 0..n groups ([FR-IAM-2](../requirements/05-functional-requirements.md#iam)) |
| **Role** | id, name, description | a named bundle of rules |
| **Rule** (grant) | id, effect, permissions[], scope{channelIds, categoryPaths, states, ownedOnly}, fieldGroups[] | contract: [`policy-rule.schema.json`](schemas/policy-rule.schema.json) |
| **Assignment** | subject (userId **or** groupId) → roleId **or** ruleId | rules attach to users *and* groups ([FR-IAM-3](../requirements/05-functional-requirements.md#iam)) |
| **RefreshToken** | id, userId, hash, familyId, expiresAt, revokedAt, rotatedFrom | rotating family; reuse ⇒ revoke family |
| **LoginEvent** | id, userId, at, ip, userAgent, result (success/failure/mfa), sessionId? | append-only; source of `lastLogin`/`lastIp` |

### 4.3 Effective policy

`effective(U) = rules(U) ∪ rules(groups(U))`, flattened through roles, **compiled once per
`permVersion`** and served by `GET /users/me/effective-permissions`. Both the services and Studio
evaluate it with the same function — see [Authorization Model §5–6](authorization-model.md#5-evaluation-normative).

## 5. The Configuration & Reference-Data aggregate {#5-the-configuration--reference-data-aggregate}

> The system's admin-editable "static lists". Full design, tiering rules and delivery model:
> **[Configuration & Reference Data](configuration-and-reference-data.md)**
> ([FR-CFG](../requirements/05-functional-requirements.md#configuration)).

Not one aggregate but **four tiers**, separated by a single test — *does code branch on the value?*

| Tier | Entity | Stored where | Editable |
|:----:|--------|--------------|----------|
| **0** | Contract enum (`Tier`, `RenditionKind`, node kinds, states, `effect`) | `@atlas/contracts` + JSON Schema — **not a row** | release only |
| **1** | **RegistryEntry** — `id, channelId?, registry, kind (Tier-0), key, labels, enabled, sortOrder, config{…}, createdBy/At` | relational, **owned by the acting service** | entries + attributes |
| **2** | **VocabularyTerm** — `id, vocabulary, channelId, key, labels{}, parentId?, sortOrder, external{}, deprecatedAt?, replacedById?, usageCount` — contract: [`vocabulary-term.schema.json`](schemas/vocabulary-term.schema.json) | relational (MAM) | full CRUD (deprecate/merge, **never delete in use**) |
| **3** | **SettingValue** — `area, key, scopeLevel, scopeId?, value, set, version, updatedBy, updatedAt` (as built, EP-33.2: `version` is the compare-and-set token and the audit revision; a reset keeps the row with `set: false`) against a code-shipped **SettingDescriptor** — contract: [`setting-descriptor.schema.json`](schemas/setting-descriptor.schema.json) | relational, owned by the acting service | value only, within declared bounds |

### 5.1 Resolution

Settings resolve **nearest-wins per key**, the same shape as category inheritance (§2.2):

```
code default → deployment → channel → category → user
```

A descriptor names the **deepest** level allowed to set the key; resolution returns the value **and
its origin level**, so Studio can render *"inherited from channel"* + *reset to inherited*.

### 5.2 Delivery

Reference data is read from a **versioned snapshot**, never row-by-row per request — the same
pattern as `permVersion`: each owning service exposes `GET /reference` with a `configVersion`, the
BFF aggregates one snapshot with an `ETag`, and writes emit
[`config.changed`](schemas/events/config.changed.payload.schema.json). Validating "is this a known
classification?" is therefore an in-memory set lookup, on every service and in the browser, and a
stale snapshot keeps an air-gapped site fully operable.

### 5.3 Cross-domain wiring

| Referencing | Points at | Note |
|-------------|-----------|------|
| `ASSET.mediaType`, `structureId`, `AssetClassification`, `AssetSubject`, `AssetTag` | VocabularyTerm / registry entry **ids** | ids are stable; labels are free to change (§1.2–1.3) |
| `ASSET_PERSON.roleForAsset` | `cast-role` vocabulary | operator-managed per [FR-TAX-4](../requirements/05-functional-requirements.md#classification) |
| `CATEGORY.keepDuration`, `reviewNeeded`, `defaultExpiry` | SettingValue at `scopeLevel: category` | category *is* a settings scope, not a parallel mechanism |
| HSM `TierPolicy` / `StorageTarget`, RIM acceptance rules/watchers, MTS profiles, BMS definitions, IAM roles | RegistryEntry (Tier 1) | already in each service's domain model — this names the shared pattern |
| Every write | audit + change-history | same diff pipeline as content edits ([FR-CFG-9](../requirements/05-functional-requirements.md#configuration)) |

## 6. The Newsroom aggregate {#6-the-newsroom-aggregate}

> Owned by [Newsroom](services/newsroom.md). News-only; optional for other customers.

| Entity | Key fields | Store |
|--------|-----------|-------|
| **Rundown** | `id, channelId, title, date, slotStart, plannedSec, state (draft→ready→onair→done), orderedStoryIds[], handoff?` | relational |
| **Story** | `id, rundownId?, channelId, slug, status (assigned→writing→review→ready→onair), assignee?, assignedRole?, dueAt?, estDurationSec?, wireId?, embargoUntil?` | relational |
| **Paragraph** | `id, storyId, seq, kind (read / clip / note), text, presenterId?, mediaRef? {assetId, inSec, outSec}, version` | relational |
| **WireItem** | `id, channelId, source, sourceName?, itemId?, receivedAt, publishedAt?, headline, body?, language?, urgency?, embargoUntil?, usedInStoryId?` | relational |
| **RundownTemplate** | `id, channelId, name, slotTime, nextDay, timezone, plannedSec, standing stories[]` | relational |

- **Rundown ⇄ Story** is ordered (`orderedStoryIds[]`); a story may exist unslotted (`rundownId`
  null) and be placed later. Reordering is a `rundown.updated`; status changes are `story.updated`.
- **A story's script is its paragraphs**, each its own row and its own compare-and-set, so two people
  can write one script and neither silently replaces the other's words (decided 2026-12-31,
  [newsroom §6.2](services/newsroom.md#62-two-people-in-one-script)).
- **A paragraph's mediaRef** points at a MAM asset with in/out — the same partial-media convention as
  [schedule items](#33-partial-media-inout) and [edit clips](#110-edit-projects--editproject-owned-by-mam).
- **WireItem** arrives via [`feed.item.received`](services/integration-feeds.md) (Integration), under
  the id Integration minted for it, and is promoted into a Story by an editor. Nobody edits one.
- **Hand-off:** `rundown.ready` → [Scheduling](services/scheduling.md) places the bulletin as **one live
  item with its clips as the sub-schedule** ([§3.5](#35-live-items--sub-schedules)), under the
  rundown's own id (decided 2026-12-31), and answers `rundown.placed` or `rundown.refused`.

## 7. The Notifications, Tasks & Inbox aggregate {#7-the-notifications-tasks--inbox-aggregate}

> Owned by [Notifications & Messaging](services/notifications.md). Both system→user and user↔user
> delivery, unified because both are permission-aware fan-out.

| Entity | Key fields | Store |
|--------|-----------|-------|
| **Task** | `id, channelId, assignee (+assigneeKind user/group), kind (approve/edit/review/generic), subjectRef {entityType,entityId}, state (open→forwarded→done/cancelled), dueAt, forwardOf?, workflowInstanceId?` | relational |
| **Notification** | `id, channelId, userId, type (Tier-1 registry key), subjectRef, severity, read, createdAt` | relational |
| **Message** | `id, channelId, from, to[] {kind,id}, threadId?, body, sentAt` | relational |
| **InboxState** | `userId, unreadCounts, lastSeen` | relational + cache |
| **Preference** | `userId, per-type channel (live/email/push), digest cadence` | relational |

- **Task** is the actionable inbox item; a **BMS human step** materializes as a task
  (`workflow.task.created` → `task.created`), and completing it emits `task.updated` that **advances
  the waiting BMS instance**. This is the one place Tasks feed back into workflow.
- **Notification** is informational (job done, mention, alert); **Message** is chat. Both fan out
  through the [WebSocket service](services/websocket.md), gated by the recipient's policy.
- **`subjectRef`** uses the shared [`EntityRef`](schemas/common.schema.json) so a task/notification
  can point at any entity (asset, schedule, story, workflow instance) uniformly.
- **Notification `type`** is a [Tier-1 registry](configuration-and-reference-data.md#22-tier-1--registries-the-important-middle):
  the *code* emits it; the *template, severity, default channels and per-role opt-ins* are admin data.

## 8. The Integration & Feeds aggregate {#8-the-integration--feeds-aggregate}

> Owned by [Integration / Feeds](services/integration-feeds.md). All third-party inbound/outbound.

| Entity | Key fields | Store |
|--------|-----------|-------|
| **InboundFeed** | `id, channelId, source, format (json/xml), schedule, mappingId, targetType` | relational |
| **OutboundFeed** | `id, channelId, shape, auth, triggerOn (event/schedule), destination` | relational |
| **Connector** | `id, channelId, kind (epg/hbbtv/social/web), config, credentialRef` | relational (creds in **vault**) |
| **MappingTemplate** | `id, sourcePaths→atlasFields, transforms` | relational / document |
| **DeliveryLog** | `id, feedId, runAt, status, receipt, error?` | relational |

- **Feeds/connectors are [Tier-1 registries](configuration-and-reference-data.md#22-tier-1--registries-the-important-middle)**
  — the *kind* is code (one adapter per connector kind), the *instances/mappings* are admin data.
- **Inbound** emits `feed.item.received` (→ Newsroom wires, MAM assets); **outbound** emits
  `publish.completed` / `publish.failed`, triggered by `schedule.updated` (EPG) or `asset.approved`
  (web/social). Credentials live in the vault; destinations are **allow-listed** per channel.
- **`MappingTemplate.sourcePaths→atlasFields`** maps external values onto Atlas ids using the
  vocabulary **`key`** ([§5](#5-the-configuration--reference-data-aggregate)), not ULIDs — so an
  import never needs to know internal ids.

## 9. The Audit & Revision aggregate {#9-the-audit--revision-aggregate}

> Owned by [Logging & Analytics](services/logging-analytics.md#64-change-history--diff-read-model).
> A **read-model projected from the audit stream** — every service is the source, Logging is the
> library. This is what powers "log/diff everything" ([FR-AUD](../requirements/05-functional-requirements.md#audit)).

| Entity | Key fields | Store |
|--------|-----------|-------|
| **AuditEvent** | `id, channelId, entityType, entityId, revision, actor, at, origin {service, action, correlationId}, delta (field-level before→after)` | append-only log + search |
| **EntityHistory** (projection) | keyed `(entityType, entityId)` → ordered revisions; periodic **snapshots** every _k_ revisions | search + cold |

- **Emit contract (normative).** Every mutating action carries a `delta` in its audit event; the
  owning service produces it at write time (it alone knows the prior state). The
  [envelope](schemas/envelope.schema.json) already carries `actor`/`correlationId`.
- **Uniform coverage.** Works for entities that version in their owner (assets, workflow defs,
  schedules — the diff aligns to their version chain) **and** those that don't (a tag rename, a
  permission change, a config edit — reconstructed from deltas). Config/vocabulary/setting changes
  ([§5](#5-the-configuration--reference-data-aggregate)) flow through this **same** pipeline.
- **Read:** `GET /history/{entityType}/{id}` (timeline) and `…/diff?from&to` (git-style field diff),
  **permission-filtered** (needs `logs:read` **and** read access to the entity). Sensitive values
  are redacted.

## Field-level permissioning

Editing is gated **per field group** by the user's effective policy — a write grant may name the
groups it covers (asset: `core`, `taxonomy`, `cast`, `rights`, `shotlist`, `files`, `web`), so "edit
metadata but not rights" is expressible. Studio calls the shared evaluator and renders a field
**read-only** when the group isn't granted; the owning service **re-enforces** the same decision.
Full semantics + the grant contract: **[Authorization Model](authorization-model.md)**
([FR-UI-13](../requirements/05-functional-requirements.md#studio), [FR-IAM-7](../requirements/05-functional-requirements.md#iam)).

## Ownership map

| Part of the aggregate | System of record | Store |
|-----------------------|------------------|-------|
| Asset core, extensible, taxonomy, cast, shot-list, version chain, relations | **MAM** | relational + document + search |
| Files: location, tier/state, integrity hash | **HSM** | location ledger + object/tape |
| Broadcast history + count enforcement | **Scheduling** | relational |
| Flow history | **BMS** | relational + durable timers |
| Change history / diff | **Logging & Analytics** | search + cold |
| Users, groups, roles, rules, sessions | **IAM** | relational + cache |
| Vocabularies (classification/subject/structure/tag/roles) | **MAM** | relational + search |
| Registries & settings | **the service that acts on them** (HSM, RIM, MTS, BMS, IAM…); global-only residue in a thin Platform Settings module | relational |

## Future aggregates (to model next)

Modeled: **Asset** (§1, incl. Files, EditProject), **Category** (§2), **Schedule** (§3),
**Identity** (§4), **Configuration & reference data** (§5), **Newsroom** (§6),
**Notifications/Tasks/Inbox** (§7), **Integration/Feeds** (§8), **Audit/Revision** (§9).

Remaining, and where they already live:

- **Workflow** (definition, instance, task) — the definition is fully specified by
  [the DSL schema](schemas/workflow-definition.schema.json); the **instance/step-history/human-task**
  runtime shape lives in [BMS §3](services/bms.md) and is surfaced as the asset **Flow** view
  ([§1.9](#19-cross-service-read-views-dotted-edges)). Lift into a numbered §10 if it needs a
  cross-service diagram.

> Aggregates are numbered (§1, §2, §3, …) and appended; the cross-cutting sections above are
> **unnumbered** so their anchors stay stable as aggregates are added.

---
_Related: [MAM spec](services/mam.md) · [HSM spec](services/hsm.md) · [Studio asset editor](studio-frontend.md) ·
[Functional Requirements §MAM/Classification/People](../requirements/05-functional-requirements.md#mam)._
