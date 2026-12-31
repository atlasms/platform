# HSM — Hierarchical Storage Manager — Service Specification

> Authority over where asset bytes physically live and every file operation on them. Summary
> card: [Service Catalog §HSM](../03-service-catalog.md#hsm--hierarchical-storage-manager).
> Template: [services/README](README.md#spec-template).

## 1. Purpose & boundaries

HSM is the **only** component that touches storage. It places, copies, moves, and deletes files
across **online / near-line / offline** tiers; tracks each rendition's location and status;
restores archived assets on demand; verifies integrity via checksums and periodic sweeps; and,
at send-to-air, copies hi-res files + the playlist to the control-room destination. It enforces
storage **least privilege**: other services request file operations through HSM and never hold
storage credentials.

**In scope:** the file-location ledger; tiering policy execution; copy/move/delete/restore;
checksum compute + verification + integrity sweeps; send-to-air file delivery (including the
control-room **path rewrite**); the on-prem **site connector** role in the
[SaaS deployment](../02-system-architecture.md#saas).

**Out of scope:** *what* a file means ([MAM](mam.md) owns metadata); *how* to encode it
([MTS](mts.md)); *which* files a schedule needs ([Scheduling](scheduling.md) decides, HSM
delivers); playlist **format** ([Scheduling](scheduling.md) serializes; HSM transports).

## 2. Requirements covered

- [FR-HSM-1…5](../../requirements/05-functional-requirements.md#hsm) — manage online/near-
  line/offline tiers; change status + copy/move/delete; on-demand restore with ETA; checksum on
  ingest and via sweeps; **all file ops go through HSM**.
- Executes send-to-air delivery for
  [FR-SCH-4](../../requirements/05-functional-requirements.md#scheduling) and the
  path-rewrite/approved-only constraint of
  [FR-SCH-5a](../../requirements/05-functional-requirements.md#scheduling).
- NFR: [NFR-SEC-4](../../requirements/06-non-functional-requirements.md#security--privacy)
  (only HSM holds storage credentials),
  [NFR-AVAIL-6](../../requirements/06-non-functional-requirements.md#availability) (asset
  masters protected by tiering + checksum),
  [NFR-PERF-7](../../requirements/06-non-functional-requirements.md#performance) (2-hour
  playlist export < 10 min), [NFR-CAP-4](../../requirements/06-non-functional-requirements.md#capacity)
  (tier semantics).

## 3. Domain model

| Entity | Key fields | Store |
|--------|-----------|-------|
| **FileEntry** (the [File](../schemas/file.schema.json) record — HSM is SoR) | id, channelId, **assetId (exactly one — files are never shared)**, kind, variant?, storage{targetId, path, tier, status}, checksum{algorithm,value}, lastVerifiedAt, sizeBytes, technical{container,codecs,duration,dimensions,bitrate,…}, provenance{producedBy,jobId,profile}, createdAt/deletedAt? — [Data Model §1.5](../data-model.md#15-files) | Relational (ledger) |
| **StorageTarget** | id, tier, kind (SAN/NAS/object/tape-gw), endpoint, credentialRef | Relational (creds in vault) |
| **TierPolicy** | id, channelId, rules (age / **usage (broadcast count, category keep-duration)** / schedule-proximity → target tier) | Relational |
| **Operation** | id, kind (copy/move/delete/restore/export), state, progress, retries | Relational (queue) |
| **RestoreRequest** | id, assetId, requestedBy, eta, state | Relational |
| **PlayoutExport** | id, channelId, scheduleId, destination, playlistKey, files[], state | Relational |

**The ledger is authoritative** for physical location; MAM references assets, HSM answers
"where are its bytes and are they intact?".

### 3.1 Tier & restore state

```mermaid
stateDiagram-v2
    [*] --> Online
    Online --> NearLine: tiering by age or usage
    NearLine --> Offline: archive policy
    Offline --> Restoring: restore requested
    NearLine --> Restoring: restore requested
    Restoring --> Online: bytes back + checksum OK
    Online --> [*]: delete by policy or manual
```

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/hsm.yaml) · events → [payload schemas](../schemas/).

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `GET` | `/assets/{id}/location` | Current tier/status/checksum of each rendition. | `asset:read` |
| `GET` | `/media/v1/{assetId}/{kind}?ch&v&ct&exp&sig` | A file's bytes for a **browser**, through a URL MAM signed ([ADR-0012](../../adr/0012-signed-media-urls.md)): verified and re-checked against the ledger on every request (live, in the signed channel, online), `Accept-Ranges: bytes` (206 / 200 / 416), `nosniff` + a sandboxing CSP. Reached through the gateway's public, streaming `/media/` route. ✅ EP-26.4 | the signed URL (`media-url-keys`) |
| `POST` | `/assets/{id}/restore` | Request restore to online; returns ETA. ✅ EP-36.1 (§13d) | `asset:restore` |
| `GET` | `/restores`, `/restores/{id}` | The channel's restore requests; one, to poll. ✅ EP-36.1 | `asset:read` |
| `POST` | `/files/operations` | Copy/move/delete (internal, permissioned; not user-facing). | Service |
| `POST` | `/internal/v1/playout/exports` | Copy schedule outputs (hi-res + playlist) to a network destination ([§13f](#13f-as-built--ep-317--send-to-airs-copy)). | Service (from Scheduling) |
| `GET` | `/operations/{id}` | Progress of a long-running op. | `asset:read` / service |
| `GET/POST/PUT` | `/tier-policies`, `/storage-targets` | Administration. ✅ policies EP-36.3 (§13d) | `storage:admin` |

## 5. Messaging

- **Emits:** `file.placed` (assetId, tier, path), `file.moved` (from→to tier),
  `restore.completed` (assetId), `checksum.verified`, `checksum.mismatch` (assetId, rendition —
  **alert**), `playout.export.completed` and `playout.export.failed` (scheduleId, exportId,
  destination).
- **Consumes:** `transcode.completed` (place new renditions + record checksums),
  `asset.deleted` (remove bytes per policy). An export is asked for by a signed request, not by
  `schedule.sent-to-air`: the playlist goes with it, and a day's list is larger than a broker message
  may be.

See [Messaging §Storage](../04-messaging-and-data.md#storage).

## 6. Key flows

### 6.1 Send-to-air export (the integration-critical one)

```mermaid
sequenceDiagram
    participant SCH as Scheduling
    participant HSM
    participant CR as Control-room destination
    SCH->>HSM: Where will each file be? (files, dest, rewrite)
    HSM-->>SCH: its path on the playout host, hash, technical metadata
    SCH->>SCH: Serialize the playlist from the answer
    SCH->>HSM: POST playout/exports (scheduleId, dest, playlist, files)
    HSM->>HSM: Hold every file to the ledger: online, those bytes, that path
    loop each hi-res file
        HSM->>CR: Copy file to destination path
        HSM->>HSM: Verify checksum at destination
    end
    HSM->>CR: Write playlist (from Scheduling's serializer), last
    HSM->>SCH: emit playout.export.completed, or playout.export.failed
```

A file that is not online stops the export instead of being restored in the middle of it: HSM brings
back what a schedule airs ahead of time (§13d), and Scheduling's pre-flight says what is still missing.

The **path rewrite** ([FR-SCH-5a](../../requirements/05-functional-requirements.md#scheduling))
is HSM's responsibility: the `src_path` written into the
[MCRList](../../integrations/14-playout-mcrlist-format.md) must resolve **on the playout host**,
so HSM's copy destination and the rewritten paths agree. This is the coupling flagged as the
main [playout integration risk](../../integrations/14-playout-mcrlist-format.md).

### 6.2 Integrity sweep
A scheduled sweep re-hashes stored files and compares against the ledger
([FR-HSM-4](../../requirements/05-functional-requirements.md#hsm)); a mismatch emits
`checksum.mismatch` (alert) and can trigger restore-from-replica. Sweeps are throttled to avoid
starving live I/O. ✅ EP-36.5 (§13d).

## 7. Dependencies

- **Object/file storage** (online SAN/NAS, near-line object, offline tape-gateway/cloud
  archive); credentials from **vault**.
- **Control-room network** (or the **site connector** in SaaS) as the export destination.
- **Relational store** for the ledger; **broker**; **Scheduling** (export trigger + serialized
  playlist); **MTS** (rendition outputs).

## 8. Scaling & performance

- **Horizontally scalable file-op workers** pulling from the operation queue (queue group);
  throughput-bound by storage and network, not CPU — except hashing.
- **Hashing/byte-movement is the one CPU/IO-heavy path**: Node streams + worker-threads handle
  most of it; the [escape hatch](../03-service-catalog.md#recommended-implementation-stack) is a
  native hasher (Rust via napi-rs) or a small Go/Rust file-mover **only if profiling shows Node
  can't saturate the storage path**.
- Meets the **2-hour playlist export < 10 min** target
  ([NFR-PERF-7](../../requirements/06-non-functional-requirements.md#performance)) by
  parallelizing per-file copies over the control-room LAN and pre-restoring near-air media.

## 9. Failure modes & degradation

| Failure | Effect | Mitigation |
|---------|--------|-----------|
| HSM down | **File ops + playout copy blocked** (critical path) | HA; operations queue is durable and resumes. |
| Storage target unreachable | Ops to that tier fail | Retry/backoff; alert; other tiers unaffected. |
| Checksum mismatch | Integrity risk | Emit alert; quarantine; restore from replica/near-line copy. |
| Restore ETA exceeded | Schedule at risk | Alert; near-air assets are restored ahead by HSM itself (§13d, EP-36.4). |
| Export path unresolved on playout host | Playout can't read media | One rule makes the copy's place and the path (§13e); every file is read back, and looked for again before the playlist is published (§13g); approved-only guard. |

## 10. Security & data sensitivity

- **Sole holder of storage credentials** ([NFR-SEC-4](../../requirements/06-non-functional-requirements.md#security--privacy));
  every other service requests ops via HSM
  ([FR-HSM-5](../../requirements/05-functional-requirements.md#hsm)).
- Encryption at rest per tier; per-tenant keys in the dedicated tenancy tier
  ([NFR-SEC-5](../../requirements/06-non-functional-requirements.md#security--privacy)).
- File-op requests are permissioned and audited; export destinations are allow-listed per
  channel to prevent exfiltration.
- HSM file-op code is **correctness-critical** → extra review, not AI-fast-tracked.

## 11. Configuration

Storage targets per tier (endpoints, credential refs); per-channel tier policies (age/usage/
schedule-proximity thresholds); checksum algorithm; sweep schedule + throttle; per-channel
control-room destinations and **path-rewrite rules**; restore concurrency limits; delete/retention
policy.

## 12. Observability

- **Metrics:** operations by kind/state, copy/restore throughput + duration, queue depth,
  restore ETA accuracy, checksum-verify rate, mismatch count, tier occupancy, export duration.
- **Logs:** every file op (asset, from→to, actor, result); export details.
- **Alerts:** `checksum.mismatch`, DLQ, restore-ETA breach, storage-target down
  ([NFR-OBS-4](../../requirements/06-non-functional-requirements.md#observability)).

## 13. Implementation notes

- **Node.js + NestJS** API + **worker processes** for byte movement/hashing (worker-threads or
  a separate worker deployment consuming the op queue). Streamed I/O throughout; never buffer
  whole masters. `node:crypto` streaming hashes; storage SDKs (S3/MinIO, filesystem, tape-gw
  APIs). **Escape hatch** reserved for the hot copy/hash loop.
- The **site connector** (SaaS) is a thin HSM edge deployment that receives export payloads and
  writes them onto the on-prem control-room network.

## 13a. As built (EP-14; [ADR-0009](../../adr/0009-hsm-storage-and-placement.md))

`apps/hsm` — built on bare Fastify, and since ADR-0014 (#736) a NestJS module on `@atlas/service-nest`
(that PR is for two reviewers and pairing, not an agent's merge: HSM's file operations are
correctness-critical). The port is transport only: the streamed placement, the content read and the
signed media read write their replies by hand as before, and a 5xx report still carries
`loggablePath`, never a media URL's signature. The owner chose **both drivers now**,
**producers push to HSM**, and **all of EP-14** in one slice; ADR-0009 records those and what
follows from them. In short:

- **Storage port, two drivers** (`driver.ts`): `fs` (a root on a SAN/NAS mount; write to a
  `.part-` file, fsync, rename — atomic; keys contained, symlinks out of the root refused) and `s3`
  (`@aws-sdk/client-s3` multipart `Upload`, aborted on failure). Every write hashes the bytes as it
  writes them. One conformance suite — fs everywhere, a real S3-compatible server (SeaweedFS) in CI.
- **Storage targets** (`targets.ts`) are a registry (`storage:admin`, audited, compare-and-set,
  disabled never deleted): tier, kind, non-secret settings, and for S3 a `credentialRef` — the NAME
  of an entry in the `hsm-storage-credentials` Secret mounted into HSM alone (`<ref>.accessKeyId`,
  `<ref>.secretAccessKey`; #713). An fs root must lie
  under the storage mounted into HSM (`ATLAS_HSM_FS_BASE`). One default per (scope, tier); a
  channel's own default wins over the platform's. The platform's first online target is made once
  from `ATLAS_HSM_BOOTSTRAP_ROOT`.
- **The ledger** (`file.ts`, `store*.ts`): one live row per (asset, kind, variant) by a partial
  unique index, `version` for compare-and-set, replicas beside it, a deleted row kept.
- **Placement** — `PUT /internal/v1/assets/{assetId}/files/{kind}`, the bytes streamed, signed over
  their SHA-256 (`signInternalDigest`, ADR-0008 widened to a producer calling HSM). The signature's
  shape, key and time are checked BEFORE the body is read, its MAC AFTER against the digest of what
  HSM wrote — so the ledger's checksum is HSM's own and the producer's. The channel, variant and
  provenance travel in the (signed) query string. A new file, a replacement (same id, new key, old
  bytes released), or the same bytes again (a no-op). `file.placed` and the audit commit with the row.
  An asset belongs to **one channel, fixed by its first file**: a placement into any other channel is
  refused `409` **whatever the kind** — not only for a (kind, variant) already present — so the ledger
  never holds one asset id under two channels (#577, how a rival could get a rendition of another
  tenant's asset into its own channel through MTS).
- **Operations** (`operation.ts`) — `copy` (a verified replica), `move` (copy, verify, compare-and-set
  the ledger, release the source), `delete` (the row keeps `deletedAt`; bytes and replicas released)
  and HSM's own `release`, the ONLY way bytes are removed — queued in the transaction that made them
  unreferenced, so a crash can leak bytes but never lose a file. A table, leased by compare-and-set,
  progress renewing the lease, retried with backoff, dead-lettered after 3; a corrupt source (its
  bytes do not hash to the ledger's checksum) is quarantined, alerted (`alert.raised`,
  `checksum-mismatch`, critical) and dead-lettered at once. In-process worker per replica.
- **Reads** — `GET /api/v1/assets/{id}/location` (asset:read on `files`, strict; the gateway sends
  this one path of `/assets` to HSM by a suffix route), `GET /api/v1/operations/{id}`, and the
  signed `GET …/files/{kind}/content` a producer reads an input from, and the signed, read-only
  `POST /internal/v1/availability` (EP-31): each asked (asset, kind, variant)'s live file — its
  channel, tier and status — or none. It alone also accepts a READ key (`hsm-read-keys`), which
  Scheduling signs with; a reader's key opens no other route (ADR-0009, widened again).
  **Channel enforcement on the content read (#577):** the signature authenticates the producer, not
  its channel — a single internal key is shared by all of MTS — so `content` takes the requesting
  job's `channelId` (in the signed query) and answers **404 for a file of any other channel**,
  exactly as for a missing one. MTS sends `job.channelId`; without it a rival's job could read
  another tenant's media by naming its asset id.
- **Enforcement (14.7)** — MTS pushes every rendition to HSM and may take its input from HSM
  (`inputFile`); its work area is scratch. `k8s:check` fails if any workload but `hsm` mounts the
  storage volume or reads the storage credentials. RIM's staging stays until an accepted file has an
  asset to belong to (15.5). MAM mirrors `file.placed` (size, variant) and now `file.moved`.

Not yet: send-to-air export (EP-31); a separate
worker deployment; worker-threads for hashing (only if profiling asks); more than one replica on a
ReadWriteOnce volume.

### EP-26.4 — media for browsers ([ADR-0012](../../adr/0012-signed-media-urls.md))

The first read of bytes that is not a producer's. `GET /media/v1/{assetId}/{kind}` verifies a URL
MAM signed (`verifyMediaUrl`, `@atlas/service-kit`) under `media-url-keys`, any current key. It
refuses an altered, expired or unsigned URL, or one that lives longer than the 4-hour ceiling,
with a 403; the reason goes to the log, with the path but never the query. It then re-checks the
ledger the way the producers' read does: the live file of `(asset, kind, variant)`, **in the
signed channel** (#577), online and available (409 otherwise). The bytes stream from the storage
driver: whole, or the one inclusive range asked for. `read(key, range)` is new on the driver
port: fs reads `start`/`end`, S3 sends `Range`, and the conformance suite holds both to it.
`ETag` is the file's checksum (`If-None-Match` → 304; a stale `If-Range` → the whole file).
`Cache-Control: private` lives as long as the URL. Metrics: `atlas_hsm_media_refused_total`,
`atlas_hsm_media_bytes_total`. **Owed:** the paired review of §5.7, as for the rest of HSM
(ADR-0009).

## 13b. As built — EP-31.10, the export allow-list

**Decided 2026-12-06** (product owner): the control-room destinations send-to-air may copy to are a
**deployment-level allow-list HSM owns**; Scheduling's export profiles name an entry
([scheduling.md §13b](scheduling.md#13b-as-built--ep-3110-export-profiles)).

- **A setting, not an env var** — `export.destinations` in HSM's settings area (`/settings/hsm`,
  EP-33.2's machinery; HSM's store gains the shared `settings` table). Deployment scope: only an
  **unscoped** `config:admin` writes it, so no channel adds a destination for itself — the same rule
  as Integration's egress allowlist. Every write is audited and announced (`config.changed`).
- **One destination per line** — `name root channel[,channel…]`, e.g.
  `mcr-a /storage/export/mcr-a ch12,ch13`. The descriptor's pattern checks the shape; HSM checks at
  the WRITE that each root, normalised, lies under its storage mount (`ATLAS_HSM_FS_BASE`) — a
  control-room share is mounted into HSM like any fs target — and refuses (422) one outside it,
  including by `..` or a sibling sharing the prefix. Empty (the default): nothing may be exported.
- **Who sees the list** — whoever may write it (`writersOnly`,
  [configuration §8](../configuration-and-reference-data.md#8-permissions)). One list holds every
  channel's control rooms and their directories, so `GET /settings/hsm` tells a channel's readers and
  its administrators that the list is set and leaves out what is on it.
- **What leaves HSM** — `GET /internal/v1/export-destinations` (signed; a READ key is enough, as
  for availability) answers each name and its channels, read fresh from the setting on every
  request. **Never the root**: where HSM writes stays in HSM. The caller holds its own resource's
  channel to the answer.

The path rewrite, the copy to a destination and its checksum at the far end are §13e–13g (◆).

## 13c. As built — EP-24.6 ◆, a purged asset's files deleted

HSM's FIRST broker consumer. MAM's `asset.deleted` (a purged asset, mam.md §13ah) becomes a `delete`
of every LIVE file of that asset in that channel, all at once (decided with the product owner
2026-12-10). Each file is one `delete` operation, queued and audited (`file-operation.queued`,
requested by `mam`, carrying the event's correlation id) in ONE transaction with the consumer's
durable seen-mark (`seen`, new here). A redelivery therefore queues nothing twice. The worker runs
them like any delete (§13a): the row keeps `deletedAt` and leaves the live set, and its bytes and
replicas are released by the operations it queues, under lease, retried, then dead-lettered.

A file belongs to its asset IN its channel, so an `asset.deleted` from another channel finds
nothing. The envelope and payload are validated; what is thrown is retried, then dead-lettered.

**For the paired review:**
- Files are read BEFORE the transaction (AGENTS.md §6). A file placed between that read and the
  commit (a late rendition of a just-purged asset) is not in the batch and stays live, because HSM
  does not know an asset's state.
- `place` does not refuse a purged asset's files.

◆ Correctness-critical (HSM deletion): two reviewers and pairing.

## 13d. As built — EP-36 ◆, tiering ([ADR-0015](../../adr/0015-hsm-tiering-restore-sweeps.md))

### EP-36.1 — restore with ETA

`POST /api/v1/assets/{id}/restore` (`asset:restore`, strict on the files group, like the other file
routes) brings an asset's files that are below online back, or only the `kinds` named.

- **A request, and an operation per file** (`restore.ts`). In one transaction each file becomes
  `restoring` (compare-and-set), its `restore` operation is queued, and the `restore_requests` row is
  written, with the audit. Asking again while a request covers the files returns that request. A file
  another request is already restoring joins the new one with the same operation, so each request
  ends when every file it named is online. Nothing below online: `200`, nothing queued. Every file
  quarantined or missing: `409`.
- **The operation** copies the bytes to the channel's online target, verifies them against the
  ledger, and points the ledger there. The lower copy stays, as a replica. `file.moved` is emitted as
  for a move, so MAM's mirror follows. A `move` down later finds that replica, **reads and hashes
  it**, and points the ledger at it without writing anything; if it is not the file any more, the
  bytes are copied afresh and the bad copy released.
- **ETA** — for each target read from: its `restore.delaySec`, then the bytes already waiting to be
  read there plus these, at its `restore.mbPerSec`. The slowest target decides. A target that says
  nothing is taken to read 100 MB/s, at once when near-line and after 300 s when offline.
- **Ending** — a pass each replica runs every worker tick closes a request once all its operations
  have ended: `completed` with one `restore.completed` (who asked, files, bytes, estimate and actual
  time), or `failed` with an alert (`restore-failed`). It is a pass because two files ending at once
  would each see the other unfinished. Past its ETA and unfinished, a request alerts once
  (`restore-eta-breach`). A restore given up leaves its file `available` where it was.
- **Lanes** — restores run in `restore.concurrency` loops per replica (settings, deployment scope,
  default 2), apart from every other operation.
- **Who sees it** — `restore.*` and `checksum.*` events and history read under `asset:read` on
  `files`, in the log and on the socket. Under the `<domain>:read` default nobody could.
- **Metric** — `atlas_hsm_restores_total{outcome}`: completed, failed, overdue.

**A defect found on the way, fixed here:** an operation's destination key was made from its id
alone. A worker that stalled past its lease, finished its copy and failed to commit then removed
"its" bytes, which were by then the ones the next worker had committed, after the source had been
released. The key now carries the attempt, and each attempt first removes what earlier ones left.

### EP-36.2 — cloud archives

An offline `s3` target may name an archive class (`s3.storageClass` `GLACIER` or `DEEP_ARCHIVE`);
its objects are written in that class and cannot be read until the archive thaws them. The classes
that read at once (`STANDARD`, `STANDARD_IA`, `GLACIER_IR`) are allowed on any tier.

- **`prepare(key)`** is new on the driver port: `ready`, or `thawing` after asking. It asks the
  OBJECT (`HeadObject`), not the target's setting, so an object a bucket's lifecycle rule archived is
  thawed as well. Asking again is how progress is checked, and never asks the archive twice. The
  retrieval is the target's (`s3.retrieval`: tier `Expedited`, `Standard` or `Bulk`; the thawed copy
  readable for `days`, 3 by default). `DEEP_ARCHIVE` offers no `Expedited`.
- **An operation that finds its source thawing is put down**, state `waiting`: no holder, no lease,
  and its attempt given back, since nothing failed. It is due again every 5 minutes. The first wait is
  audited; the checks are not. After 7 days it is given up, longer than any retrieval takes.
- **ETA** — unless the target sets its own `restore` speed, the delay is the longest AWS states for the
  class and tier: `GLACIER` 5 min, 5 h, 12 h; `DEEP_ARCHIVE` 12 h, 48 h.
- **A kept copy in an archive is not thawed to be checked** (ADR-0015 §4). Its presence and size are
  taken, on the hash made as its bytes were sent.
- **Credentials** — the target's key needs `s3:RestoreObject` as well as read, write and delete.
- Reading a file that is archived is a `409`, "restore it first", on every read route.

**Not tested against a real archive.** No server CI can run has one. `test/archive.test.ts` holds the
driver to a stand-in that answers as S3 documents, through the real SDK.

### EP-36.3 — tier policies

A policy (`/tier-policies`, `storage:admin` in the channel; compare-and-set, audited, disabled never
deleted) sends a channel's files **down** to its tier when a rule is met. With no enabled policy
nothing moves. It never deletes and never brings a file up.

| Rule | Met when |
|------|----------|
| `unusedDays` | that many days since the file was placed or last aired, whichever is later |
| `keepDurationOver` | the category's `keepDuration` has passed since the last airing, and none is scheduled. No `keepDuration`: never, the media stays online (FR-HSM-6) |
| `usedUp` | the airings `allowedBroadcastCount` allows are done and none is scheduled; where there is a `keepDuration` too, once it has passed (data-model §2.5's example) |

Whatever the rules say, a file stays when it airs within `aheadHours` (48; the largest among the
channel's enabled policies counts for all of them), arrived less than
`minDays` (7) ago, is not `available`, or is not one of the policy's `kinds` (originals and broadcast
masters). Several policies: the deepest tier whose rule is met.

- **The decision** is one pure function (`tiering.ts`, `tierDecision`).
- **What it knows of use** is HSM's own read model (`usage-consumer.ts`): `asset.approved` and
  `asset.updated` say `keepDuration` and `allowedBroadcastCount`, and `schedule.updated`'s new
  `media` says every item that airs a media, at any level. An airing is a placement whose end has
  passed, in any state of its schedule: the data model counts every placement, and there is no as-run
  log. A schedule's airings are replaced by version, a retention field by the moment it was said, so
  messages out of order do no harm. A new durable reads the stream from its start, so an upgrade
  learns what was approved and scheduled before it.
- **The plan** runs every 15 minutes (`ATLAS_HSM_TIERING_INTERVAL_MS`), on one replica at a time (a
  task lease). It queues ordinary `move` operations carrying the policy and the reason, which the
  audit keeps. At most 100 of a channel's planned moves are unfinished at once. One that was given up
  is not planned again for a day.
- **Asked twice more.** The same decision is made again when the move starts, and after its bytes are
  copied, before the ledger changes: media scheduled in between stays online, the copy is removed, and
  the operation completes with a `note`.
- **Metric** — `atlas_hsm_tiering_planned_total`. An enabled policy whose tier has lost its default
  target is a warning in the log at each pass.

**Limits.** `keepDuration` is the value at approval; a category edited later is not heard until the
asset is approved again. The use of media whose schedules were never announced (made outside Atlas)
is unknown, so for those only `unusedDays` means anything.

### EP-36.4 — restored ahead of air

Every minute (`ATLAS_HSM_PRE_RESTORE_INTERVAL_MS`) HSM looks for files below online that a schedule
airs, in its own read model, and starts a restore for each one whose time has come:

`start of the airing − near-air hours − the file's own ETA ≤ now`

- **Near-air hours** is the largest `aheadHours` of the channel's enabled tier policies, or 48. The
  policies use the same number, so nothing is sent down only to be brought straight back.
- **Which file:** the rendition the item names, else the broadcast one, as Scheduling's validation
  asks for. An asset is one restore request, `requestedBy: hsm`, with the airing in `airsAt`.
- **The order** is by airing. Each file queued lengthens the next one's ETA on the same storage, so a
  whole reel on a slow target starts earlier than one file would.
- **Too late:** when the ETA is after the airing, the restore starts anyway and a **critical** alert
  says so (`restore-late-for-air`). One that is given up raises `restore-failed` and is tried again
  after an hour.
- **No lease.** Any number of replicas may look at once: the restore starts by compare-and-set on the
  file.
- **Metric** — `atlas_hsm_pre_restores_total`. A channel with no online target is a warning in the log.

An item already on air is not restored for that airing. Airings HSM recorded before this story say no
rendition and count as broadcast until their schedule next changes.

### EP-36.5 — integrity sweeps

Every stored copy, primary and replica, is read back and hashed, the one checked longest ago first.

| Setting (deployment) | Default | |
|------|------|------|
| `sweep.cron` | `0 3 * * *` | When a sweep starts: five fields, UTC. A schedule that names no time is a 422 at the write. |
| `sweep.everyDays` | 30 | A sweep reads the copies last checked, or written, this long before it started. 0: off. |
| `sweep.throughputMBps` | 200 | The most it reads per second, over all storage. |

- **No sweep record.** What is due follows from the schedule and each copy's own last check
  (`checked_at`), so a sweep goes on where it was after a restart. One replica sweeps at a time (a task
  lease, kept while a long file is read).
- **A match** sets `lastVerifiedAt` and emits `checksum.verified`. The file's version does not change,
  so an operation under way keeps its compare-and-set. No `audit.recorded`: nothing about the file
  changed, and the event is the record.
- **A mismatch is read twice** before it is believed. Then the ledger is asked again whether the copy
  is still there: a file moved while it was being read is not corrupt.

| Found | What HSM does |
|------|------|
| The primary is corrupt or its bytes are missing | The file is `quarantined`, `checksum.mismatch`, a **critical** alert that says whether there is another copy |
| A replica is corrupt or missing | It is dropped and copied again, `checksum.mismatch`, a warning |
| One copy cannot be read, on storage that answers | No proof against the file: a warning (`copy-unreadable`), tried again in a day |
| The storage does not answer | Left alone for ten minutes, with everything on it. The rest goes on |
| It is in an archive | Not thawed. That it is there with its size is checked, and `lastVerifiedAt` is not touched |

**Repair.** Every minute, a quarantined file that has a replica gets a `repair` operation, whoever
quarantined it: a sweep, or a move that found its source corrupt. It writes the bytes again under a new
key on the file's own storage, from the first replica that still hashes to the ledger's checksum
(online first, an archive last), and releases the corrupt ones in the same commit. `file.moved`, with
the same tier twice, tells MAM the new path. When no replica will do, a critical alert
(`repair-failed`), and another try after a day. Repairs run in the restore workers.

**Metrics** — `atlas_hsm_sweep_copies_total{outcome}`, `atlas_hsm_sweep_bytes_total`.

**Limits.** A corrupt proxy or thumbnail with no replica is not made again by itself: transcode the
asset again. A file in an archive class is only as intact as the archive says until it is restored,
which hashes it.

**For the paired review:** that race and its test (`LEASE: a worker that outlived its lease…`); the
order in `commitPlace`; what makes a sweep quarantine a master (`checkCopy`), and what a repair trusts
(`executeRepair`); whether two copies of restored media is what sites want; taking an archived
copy by its size; `usedUp` applying when there is no `keepDuration`, where FR-HSM-6 could be read to
keep such media online.

## 13e. As built — EP-31.8 ◆, the playout's side of a path

A playlist names each file by the path the **playout host** opens, and HSM copies the file to where
that path leads. If the two disagree the channel airs nothing, so both come from one function
(`playout.ts`):

- **`exportKey`** says where a file goes under a destination:
  `<channel>/<asset>-<kind>[.<variant>]-<first 16 of its SHA-256>.<type>`. HSM writes there.
- **`playoutPath`** says the same place from the playout host: the profile's `playoutRoot`, then that
  key in the profile's separator. The playlist carries it.

- **A file is named by its content.** A rendition made again is another file beside the old one. So a
  copy never replaces bytes that a playlist already on air is reading, and a schedule sent twice finds
  its files already there.
- **The type** is the one MTS records of every rendition it writes (`technical.fileType`). A file
  without one has no path, because a playout tells a file by its extension: transcode it again.
- **A path Windows cannot open** (over 259 characters) is refused, before a playlist names it.

`POST /internal/v1/playout/files` answers it for a reel's files, with what MTS measured of each, its
hash and the time the copy will carry. Signed; a READ key is enough, because it changes nothing. The
destination must be one of the channel's on the allow-list (§13b), and another channel's file is not
found. The directory HSM writes to is never in the answer.

**For the paired review:** that a playlist's path and the copy's place can only come from the one key;
16 digits of the hash as the name (the whole hash is what the export checks).

## 13f. As built — EP-31.7 ◆, send-to-air's copy

`POST /internal/v1/playout/exports` (`export.ts`): Scheduling writes the playlist, and HSM carries it
with every file it names. Signed with a key from `hsm-export-keys`, which opens this route and no other
([ADR-0009 §3](../../adr/0009-hsm-storage-and-placement.md)). Idempotent by the caller's id.

- **Held to the ledger first.** Every file must be online, be the very bytes the playlist was written
  from, and end up where the playlist says. Otherwise the export is refused whole, a 409 that names
  every file at fault, and nothing is copied.
- **One operation per file** (`export`), on the ordinary queue: leased, retried with backoff, given up
  after three attempts. They have worker loops of their own, `export.concurrency` of them per replica
  (default 4), so a slow share holds up nothing else and nothing else holds up a channel going to air.
- **The playlist is written last** (`publish`), once every file is there, and renamed into place. A
  playout reads the old list or the whole new one, and one that fails leaves the old list where it was.
- **What is there already is not sent again.** A file whose size, time and hash are right is left. The
  hash is read from the share, so sending a day again costs reading it.
- **Bytes that are not the ledger's are never put in place.** They mean the stored file is corrupt: it is
  quarantined, as any transfer would, and the export fails.
- **The copy carries the time the playlist states** for it. A share that does not let HSM set a
  file's time fails the export, and says so.
- **A share that is not mounted** fails the copy: HSM never makes a destination's directory. An empty
  mount point looks like a mounted share, though, so mount shares so that a pod without one does not
  start.
- **A newer export for the same playlist ends an older one**, and does not write while the older one's
  writer still runs.

**It ends** in `playout.export.completed`, or in `playout.export.failed` with the reason and a
**critical** alert (`playout-export-failed`). The first file given up ends the export at once. Every
step is audited (`playout-export`). Messages name the destination, never HSM's directory.

**Metric** — `atlas_hsm_playout_exports_total{outcome}`. **Setting** — `export.concurrency`.

**Limits.** Nothing removes files from a destination: old copies stay until the control room clears
them. Exports are taken in the order they came, whatever the channel.

**For the paired review:** the order in `settleExports` (files, then the older writer, then the
playlist); `atDestination`, which asks again for the destination at every attempt; that a leased
writer which stopped renewing could still finish its rename after the next one's.

## 13g. As built — EP-31.9 ◆, what was sent is checked where it landed

A playlist airs unattended, and no integrity sweep reads a control room's share. So HSM checks, before
the playout can see a playlist, that what it names is there and right:

1. **Every copy is read back** from the destination, whole, and hashed again before it is renamed into
   place. What does not match is removed and tried again; after three attempts the export fails. The
   stored file is not blamed: its bytes matched as they were read.
2. **Its size and time are looked up** once it is in place. The playlist states the time. A share that
   takes the time without a word and keeps its own fails the export.
3. **Every file is looked for again** just before the playlist is written, by size and time. The first
   may have been copied an hour before the last, and the share is not HSM's alone. A file removed or
   changed since fails the export, naming the assets. Sent again, only those are copied.
4. **The playlist is read back** as the files are.

A failure leaves the playout with the playlist it had, and raises the alert of §13f.

**It costs a second full read.** On a full-duplex link other copies go out while one is read back, but a
long single file takes about twice as long. At 1 Gb/s a 2-hour programme of 50 Mb/s is some 7 minutes
out and 7 back, over [NFR-PERF-7](../../requirements/06-non-functional-requirements.md#performance)'s
ten; at 10 Gb/s it is under two in all. Size the control-room link for it, or send earlier.

**What it cannot see**

- A read-back may be answered by the memory of HSM's own node instead of the share. The copy is
  flushed to the share first, so the share has said it has the bytes; a share that says so falsely is
  not caught until the day is sent again.
- That the playout host reaches the share by the path the profile gives. Only a test day loaded in the
  playout shows that.
- What happens to the share after the playlist is there.

## 14. Open questions / future

- Partial-file/growing-file operations for edit-while-ingest.
- Multi-site replication topology + DR RPO/RTO drills
  ([NFR-AVAIL-5/6](../../requirements/06-non-functional-requirements.md#availability)).
- LTO/tape library driver matrix vs. cloud-archive-only for the offline tier.

---
_Related: [Scheduling](scheduling.md) · [MTS](mts.md) ·
[MCRList format](../../integrations/14-playout-mcrlist-format.md) ·
[Messaging §Storage](../04-messaging-and-data.md#storage)._
