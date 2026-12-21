# RIM — Recording & Ingest Management — Service Specification

> The entry point: brings media in from files, watchers, FTP/upload, and recording. Summary
> card: [Service Catalog §RIM](../03-service-catalog.md#recording--ingest-management-rim).
> Template: [services/README](README.md#spec-template).

## 1. Purpose & boundaries

RIM is how bytes **enter** Atlas. It detects or receives incoming media, validates it against
per-source **acceptance rules**, extracts technical metadata, computes an initial checksum, asks
[HSM](hsm.md) to place the bytes, creates the asset in [MAM](mam.md), and requests the first
proxy+thumbnail from [MTS](mts.md). It also **records** live streams/broadcasts and segments
them into files.

**In scope:** web/chunked upload endpoints; folder-watch sources — which is how FTP arrives
(below); stream/broadcast recording + segmentation; acceptance-rule evaluation; technical-metadata extraction (ffprobe);
initial checksum; ingest queue + quarantine; the Ingest/Import page's backing API.

**Out of scope:** where bytes physically live and integrity over time ([HSM](hsm.md)); the
rendition set beyond kicking off the first proxy ([MTS](mts.md)); the metadata system of record
([MAM](mam.md)); business workflow around approval ([BMS](bms.md)).

## 2. Requirements covered

- [FR-ING-1…7](../../requirements/05-functional-requirements.md#ingest) — upload/FTP/watch,
  resumable uploads, recording+segmentation, acceptance rules, reject/quarantine with reason +
  notification, technical metadata + checksum on accept, and appearance on the Ingest page.
- Feeds [FR-HSM-4](../../requirements/05-functional-requirements.md#hsm) (ingest-time checksum),
  [FR-MTS-2](../../requirements/05-functional-requirements.md#transcode) (initial proxy+thumb).
- NFR: [NFR-PERF-6](../../requirements/06-non-functional-requirements.md#performance) (≥100
  items/hour sustained), [NFR-PERF-4](../../requirements/06-non-functional-requirements.md#performance)
  (proxy+thumb < 3 min, via MTS).

## 3. Domain model

| Entity | Key fields | Store |
|--------|-----------|-------|
| **IngestJob** | id, channelId, source, state, receivedPath, size, techMeta, checksum, reason?, assetId? | Relational |
| **Source** | id, channelId, kind (upload/ftp/watch), connection config, enabled | Relational |
| **Recorder** | id, channelId, input (SDI/stream URL), segmentDuration, schedule, state | Relational |
| **AcceptanceRuleSet** | id, channelId, scope (source/type), rules[] (container, minSize, aspect, …) | Relational |
| **Segment** | recorderId, index, path, tcIn/tcOut, checksum | Relational |

### 3.1 Ingest state machine

```mermaid
stateDiagram-v2
    [*] --> Detected
    Detected --> Validating
    Validating --> Rejected: fails acceptance
    Validating --> Quarantined: needs review
    Validating --> Accepted: passes
    Accepted --> Registered: asset created in MAM and placed in HSM
    Registered --> [*]
    Rejected --> [*]
    Quarantined --> Accepted: operator override
    Quarantined --> Rejected: operator discard
```

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/rim.yaml) · events → [payload schemas](../schemas/).

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `POST` | `/uploads` | Start a chunked/resumable upload; returns an upload id. | `ingest:write` |
| `PUT` | `/uploads/{id}/parts/{n}` | Upload a chunk (resumable). | `ingest:write` |
| `POST` | `/uploads/{id}/complete` | Finalize → creates an IngestJob. | `ingest:write` |
| `GET` | `/ingest/queue` | The Ingest/Import page listing. | `ingest:read` |
| `POST` | `/ingest/{id}/accept` · `/reject` | Manual disposition of a quarantined job. | `ingest:approve` |
| `GET/POST` | `/watchers`, `/recorders`, `/acceptance-rules` | Source/recorder/rule administration. | `ingest:admin` |

## 5. Messaging

- **Emits:** `ingest.detected` (source, path, size), `ingest.accepted` (assetId, tech metadata,
  checksum — the fan-out that triggers MAM/MTS/AI), `ingest.rejected` (reason, rule),
  `recording.segment.completed` (recorderId, segment).
- **Consumes:** `acceptance-rules.updated` (reload rules); `schedule.updated` — a schedule's live
  items, for recorders that follow the schedule (EP-39.4, below).
- **Commands issued (sync/async):** HSM place-file; MAM create-asset; MTS
  `transcode.job.create` for the initial proxy+thumbnail.

See [Messaging §Ingest](../04-messaging-and-data.md#ingest).

## 6. Key flows

### 6.1 Upload → accepted asset

```mermaid
sequenceDiagram
    participant U as Studio/Uploader
    participant RIM
    participant HSM
    participant MAM
    participant MTS
    U->>RIM: chunked upload → complete
    RIM->>RIM: ffprobe (tech meta) + checksum
    RIM->>RIM: Evaluate acceptance rules
    alt accepted
        RIM->>HSM: place bytes (online tier)
        RIM->>MAM: create asset (tech meta + checksum)
        RIM-->>MTS: transcode.job.create (proxy+thumb)
        RIM->>RIM: emit ingest.accepted
    else rejected/quarantined
        RIM->>RIM: emit ingest.rejected (+ notify)
    end
```

### 6.2 Recording & segmentation
A recorder captures an SDI/stream input via an FFmpeg process, writing rolling segments of the
configured duration ([FR-ING-3](../../requirements/05-functional-requirements.md#ingest)); each
completed segment becomes an ingest job (checksum + place + register) and emits
`recording.segment.completed`. Segmentation is crash-safe: a partially written segment is
finalized or discarded on restart.

> **Decided in [ADR-0007](../../adr/0007-recorders.md):** recorders record inside recording windows,
> each hour as its own file from 5 s before to 5 s after it — two recorder workers take turns, so
> the files overlap by 10 s — stream-copied from an IP feed (multicast, or SRT that serves several
> readers), a crash's partial kept and continued at once. A separate
> `rim-recorder` worker uploads each file to RIM, where it is an ordinary `IngestJob`. SDI later,
> through a capture helper that serves the recorder an IP feed; third-party recorders through
> folder watchers. Measured, not assumed — the ADR's evidence.

## 7. Dependencies

- **HSM** — place incoming bytes; RIM never writes storage directly
  ([FR-HSM-5](../../requirements/05-functional-requirements.md#hsm)).
- **MAM** — create the asset record.
- **MTS** — first proxy+thumbnail.
- **FFmpeg/ffprobe** — technical metadata + capture/segmentation.
- **Relational store**, **broker**, **Notifications** (reject alerts).

## 8. Scaling & performance

- **Upload endpoints scale statelessly**; large files are chunked/resumable
  ([FR-ING-2](../../requirements/05-functional-requirements.md#ingest)) and streamed to HSM to
  bound memory.
- **Watchers are singletons per source** (one owner per watched folder to avoid double-pickup —
  use a leader lock).
- **Recorders scale per capture channel** (one process per input).
- Sustains **≥100 items/hour** without queue growth
  ([NFR-PERF-6](../../requirements/06-non-functional-requirements.md#performance)); checksum +
  ffprobe are the per-item cost — offload hashing to worker-threads.

## 9. Failure modes & degradation

| Failure | Effect | Mitigation |
|---------|--------|-----------|
| HSM unavailable | Can't place bytes → ingest stalls | Queue jobs in `Accepted`, retry; alert (critical path). |
| MTS backed up | Proxies late, asset still registered | Ingest doesn't block on transcode; proxy arrives later. |
| Watcher double-pickup | Duplicate ingest | Leader lock + idempotency on source path + checksum. |
| Recorder crash mid-segment | Partial file | Finalize/discard on restart; segment checksummed before registration. |
| Malformed/oversized upload | Rejected | Acceptance rules + size caps; quarantine with reason. |

## 10. Security & data sensitivity

- Upload endpoints are authenticated and size/type-limited; scanned per acceptance rules.
- FTP credentials and watcher paths are secrets (vault) — RIM holds source connection config,
  not storage credentials (those stay in HSM).
- All dispositions audited (who accepted/rejected what, and why).

## 11. Configuration

Per-channel sources (upload/FTP/watch) and their connection details; acceptance rule sets
(container/format, min size, aspect-ratio match, custom checks —
[FR-ING-4](../../requirements/05-functional-requirements.md#ingest)); recorder inputs, segment
durations, and recording schedules; chunk size + resumable-upload TTL; quarantine policy.

## 12. Observability

- **Metrics:** ingest rate (items/hour), accept/reject/quarantine ratios, time-to-register,
  checksum+ffprobe duration, watcher lag, recorder health, upload throughput/resume rate.
- **Logs:** every disposition with reason and rule id.
- **Traces:** correlation id from upload/detect through place→register→proxy.

## 13. Implementation notes

- **Node.js + NestJS** with worker processes/threads. Streamed chunked upload (`busboy`/tus-
  style resumable); `child_process` around **ffprobe/FFmpeg** for metadata and capture;
  worker-threads for checksum on large files (escape hatch to a native hasher only if profiling
  demands). `chokidar`/native inotify for folder watch behind a leader lock.
- Stream bytes to HSM rather than buffering whole files.

## 13a. As built (EP-15.1)

`apps/rim` — built on bare Fastify, and since ADR-0014 (#736) a NestJS module on `@atlas/service-nest`:
one controller per area, the recorder's signed hand-off behind `InternalSignatureGuard` and out of
the public document, the served `/docs` held to [`rim.yaml`](../openapi/rim.yaml) by a test. The
recorder worker (`recorder-main.ts`) serves only probes and stays bare Fastify. The upload is the first arrow of
§6.1 and FR-ING-2, with one decision the stub left open made explicit: **the server sizes the parts.**
`POST /uploads` answers with `partSizeBytes` (8 MiB, `ATLAS_UPLOAD_PART_BYTES`) and `partCount`;
every part but the last is exactly that long, and a part of any other length is refused before it
is stored. `GET /uploads/{id}` lists the parts held, so a resume needs no client-side bookkeeping;
a part sent again wins; completion with a hole is a 409 that names the holes. Completion assembles
in part order, hashing the bytes written — the job's `checksum` is of those — and commits the
`IngestJob` (state `detected`), `ingest.detected` and the `audit.recorded` delta in one
transaction; asking again returns the same job. Staging is a volume of RIM's own, swept on the
resumable-upload TTL (§11), and the received file waits there for HSM: RIM does not write storage
(FR-HSM-5). The tus protocol was not adopted — the three-verb shape above is what Studio's
uploader (EP-20.3, progress in the EP-20.8 tray) needs, and the gateway carries only a per-prefix body cap for it.
`apps/rim/README.md` has the semantics and the configuration.

**EP-15.3 acceptance, EP-15.6 the queue and review.** Validation follows completion as its own
transaction, guarded by the state it read, so the request's validator and the recovery loop's
cannot both apply a verdict; a job left `detected` by a crash is picked up by the sweep tick.
The `AcceptanceRuleSet` of §3 is as designed — per channel, scoped to every job, a source kind or
a source, `rules[]` — with the vocabulary `container` / `minSizeBytes` / `maxSizeBytes` /
`aspectRatio` (a Tier-0 enum, in `rim.yaml`), each rule saying whether failing it rejects or
quarantines; the worst failure decides. One thing §3.1 left implicit is now explicit: a rule
that cannot be evaluated from what is known quarantines rather than passes. The review is
`accept`/`reject` on a `quarantined` job only. `ingest.rejected` is emitted for a hold
and a refusal alike (`quarantined` says which); `ingest.accepted` waits for 15.5, since its
contract carries MAM's `assetId`. Rejected bytes are discarded from staging; the row is the
record. The §4 table's `/ingest/queue` is a keyset page, and `GET /ingest/{id}` was added for the
uploader to poll. Studio's Ingest panel is switched on against it.

**EP-15.4 the probe.** `Validating` is persisted as §3.1 draws it: the job is taken there
(guarded by `detected`), ffprobe reads the received file as a child process outside any
transaction — §13's `child_process` around ffprobe, not a worker pool; the checksum is already
computed while the parts are assembled, so nothing here needs a worker thread — and the verdict
commits guarded by `validating`. The report becomes `TechnicalMetadata` (the `$def` §5's
`ingest.accepted` carries) on the job. What the tool says about the bytes is a verdict — a file
it refuses is quarantined with its words — and what goes wrong with the tool is not: the job
stays `validating`, readiness shows it, the loop retries. ffprobe ships in RIM's image only
(`APK_PACKAGES=ffmpeg`); §9's "malformed upload → rejected" is, as built, "held for a person".

**EP-15.2 folder watchers.** A `Source` of kind `watch` (§3) is a `Watcher` at `/watchers`
(`ingest:admin`, audited, disabled not deleted). Four decisions this document left open:
**polling, not the inotify §13 suggests** — a drop folder is usually a network share, and inotify
on one sees only this host's writes; **settled** means size and mtime unchanged for the watcher's
`settleSeconds`, re-checked after the copy; the **leader lock** of §8 is a lease row per watcher
(holder, expiry) taken by compare-and-set and renewed each scan, because a rolling update runs two
pods at once; and §9's **"idempotency on source path + checksum"** is a pickup ledger keyed
(watcher, name, checksum) committed in the job's transaction, with size and mtime kept so a file
already taken is not read again, and the source removed only after the commit. The watch root is
shared by every channel, so a watcher's path is relative to `<root>/<channelId>/` and contained on
the real path — a channel administrator cannot watch another channel's drops, by symlink or
otherwise. A watched file becomes the same `IngestJob` a completed upload does. The audit trail of
RIM's administration — watchers and acceptance rule sets — reads under `ingest:admin` in the log.

**EP-39, slice 1a — recorders and their plan** ([ADR-0007](../../adr/0007-recorders.md)). A
`Recorder` at `/recorders` (`ingest:admin`, audited, disabled not deleted): an IP feed (a URL
that may carry no credential — an SRT passphrase is a Secret it names), IANA `timezone`, recording
`windows` (days and `HH:MM` ranges; windows that overlap or touch at midnight are one recording),
`fileMinutes` on a grid from local midnight (it must divide a day), `padSeconds`. RIM PLANS
captures 24 h ahead — once a minute, and at once on every write: each file one grid slot clipped
to its window, captured `pad` before to `pad` after, the slot alternating along the whole sequence
(continued across plan runs) so neighbouring files are always the two workers of decision 4. DST is
exact: a spring night's skipped hour is not a file, an autumn night's repeated hour is one two-hour
file. A capture is a COLUMNAR row; the lease is one conditional UPDATE whose rule is ADR-0007's —
granted when planned, lapsed or a renewal, and never to a worker already running an overlapping
capture of the same recorder, which holds under failure too. A replaced recorder is planned again
(what has not started goes; what runs finishes); disabled plans nothing; a planned capture whose
span ended untaken is `missed`, and logged as an error. Planning and leases are not audited rows —
the recorder is, and the run (slice 1b) will be. Slice 1b is the `rim-recorder` worker.

**EP-39, slice 1b-i — the hand-off** ([ADR-0008](../../adr/0008-internal-signed-calls.md)). A
finished capture's file reaches RIM through three SIGNED internal routes — start an upload for a
capture, put a part, complete — the same server-sized, resumable parts as any upload, on routes the
gateway never serves. Authority comes from the capture the request names (its channel; the
recorder as `source`; `rim-recorder` as actor), never from the request. Completion creates the
job (`sourceKind: recorder`), links the capture to it by compare-and-set, and emits
`recording.segment.completed` (redefined for a handed-over file: capture, job, grid slot, part,
`partial`, size, checksum) in one transaction. Only a `completed` or `partial` capture is handed
over, once. A recorder's upload is not found on the gateway-facing upload routes, and a person's
upload is not found on the internal ones. The key is a Secret (`rim-internal-keys`), optional: RIM
runs without it and refuses every internal call.

**EP-39, slice 1b-ii — the worker.** `rim-recorder`, a StatefulSet of two (RIM's image,
`node src/recorder-main.ts`, RIM's schema): the pod name is the lease holder and each pod has its
own volume, both surviving a restart. Every second it recovers (first pass: a capture it held as
`running` is `partial`, continued), renews its leases, starts what is due — a planned capture, or
one whose worker is gone, marked `partial` for its old holder and continued here as the next part —
and hands every finished file on its disk to RIM (signed, ADR-0008), deleting it only when RIM has
made it a job. A capture ending at its span's end is `completed`; anything else is `partial`, kept,
and continued at once, a feed failing straight away backing off (2 s, 4 s, … 30 s). An empty file
is `missed`, not handed over. SIGTERM stops every capture (FFmpeg finishes its file), marks it
partial and continues it for the other worker. The capture is FFmpeg with stream copy, MPEG-TS,
packets flushed and — found by its real-binary test — 1 s of input probing, without which a crash
in the first seconds left no file at all (ADR-0007 evidence 6).

**EP-39, slice 2a — recorder health.** Blank intervals are not acceptable, so every hole is said
out loud: a capture marked `missed` (untaken by any worker, an empty file, a file lost with its pod)
raises `alert.raised` — `recording-missed`, **critical** — and one cut short and continued
(`partial`: a crash, a lost worker, a drain) raises `recording-partial`, **warning**; each in the
transaction of the state change, through RIM's outbox (the worker writes RIM's schema, so its
alerts leave by RIM's relay), naming the recorder as subject and the file's span in the message.
The audit log reads alerts under `ops:read`. `GET /recorders/status` answers per recorder what is
recording now (on which worker — two during an overlap) and the missed and partial files of the
last 24 h; Studio's Recorders list shows it. `atlas_rim_captures_missed_total` counts the holes
with no label. The unicast relay (slice 2b) waits on how a site's unicast feeds reach the cluster.

**EP-15.5 registration — an accepted file becomes an asset** ([ADR-0009](../../adr/0009-hsm-storage-and-placement.md)).
§6.1's "place bytes, create asset, transcode, emit" is done as one step after acceptance, and
asynchronously: `accepted` → `registered`. RIM pushes the staged file to HSM as the asset's
`original` (`@atlas/hsm-client`, signed over the checksum computed when the bytes were received —
HSM's own hash must equal it), and only once HSM holds it does the job become `registered`, with
`ingest.accepted` and the audit in one transaction; the staged copy is removed after the commit,
never before. **The asset id is the job id**: a ULID already, one job is one asset, and deriving it
means a retry — or two registrars racing — place the same bytes under the same asset (HSM treats the
same bytes again as a no-op), with nothing to write first. Registration runs right after a validation
that accepts and after an operator's accept; `registerPending` on the sweep tick takes whatever did
not finish (HSM away, a crash, a deployment that just gained its HSM key). Without an HSM key RIM
still accepts, and the jobs wait in staging. `ingest.accepted` carries what MAM creates the asset
from — title (the filename without its extension), mediaType (video/image/audio/other from the
probe), fileType (the extension), createdBy (who brought it in) — and what MTS picks the first
renditions by. MAM creates the asset under that id; MTS queues the first renditions from HSM's
original. Studio's queue links a registered job to its asset.

**Ingest carries a category (EP-34.2, decided 2026-12-06).** An upload's start, a watch folder and a
recorder may name `categoryId` ([rim.yaml](../openapi/rim.yaml) 0.2.0): the category the assets are
filed in, and the one BMS selects their workflow by ([bms.md §13k](bms.md#13k-decided--ep-341-flow-selection-by-scope-2026-12-06)).
Filing in a category is an `asset:write` on its path, which only MAM can judge — RIM knows an id,
never a path — so RIM **asks MAM before anything is written**: `POST /internal/v1/ingest-category`
on MAM, signed with `mam-read-keys` ([ADR-0008](../../adr/0008-internal-signed-calls.md) amended),
naming the channel, the category and the person — the uploader, or whoever saves the watcher or
recorder (a replace asks again, as the person saving it now). MAM's 403 or 422 is relayed as it
said it; MAM away, or no key configured, is a 503 — never an unchecked yes. The category then rides
the upload, the job (a recorder's file takes its recorder's; a watcher's pickup its watcher's) and
`ingest.accepted`. Studio's upload, watcher and recorder forms each have a category picker (the
channel's tree; a category that takes no media is shown but not choosable — EP-39.8).

**Timecode on a recorded file (EP-39.3; ADR-0007 decision 13).** When a recorder's file is handed
over, RIM probes it (the header only) for its frame rate and stamps `recording.segment.completed`
with `tcIn`/`tcOut`: the time of day of the capture's start and end by the worker's clock, in the
recorder's zone, `HH:MM:SS:FF` at the file's rate — non-drop-frame, counted at the nominal rate, as a
time-of-day stamp is. A file the probe cannot read gets no timecode rather than a guessed one; it is
judged by validation like any file. Embedded SMPTE timecode remains later work.

**Live schedule items drive recording (EP-39.4, decided 2026-12-08).** A recorder with
`followsSchedule` ([rim.yaml](../openapi/rim.yaml) 0.3.0) records, besides its own windows, every
LIVE item of its channel's schedules: each item's span is one more window, merged with any it
touches, padded and cut on the file grid like the others, slots alternating straight through. Such a
recorder may have no windows of its own. Scheduling announces a schedule's top-level live items with
every `schedule.updated` — the whole set as it is after the change, with the schedule's `version` —
and RIM keeps them (`live_spans`, `live_schedules`), replacing a schedule's set only over an older
version, so a redelivery or a late message changes nothing. A change then replans the following
recorders' captures that have NOT started (`deletePlanned` + plan): a live item moved or removed
moves or drops its files before they begin; a capture already running finishes as planned. Studio's
recorder form has *Also record the channel's live schedule items*.

**FTP is a watched folder (EP-39.7, decided 2026-12-08).** FR-ING-1's "via FTP" is met by the
folder watcher (EP-15.2), not by an FTP client or server in Atlas: the site's FTP (or SFTP) drop is
mounted into RIM as a volume — under the watch root, in the channel's directory — and a watcher on
it takes each settled file like any dropped one (`sourceKind: watch`). No FTP credentials are held
by Atlas, no FTP port is exposed, and the watcher's guarantees carry over unchanged: files are taken
only once they have settled, the pickup ledger stops a file being taken twice, and `afterPickup`
decides whether the source is deleted or kept. A site whose FTP server cannot be mounted (a remote
host with no shared storage) syncs it onto a mounted volume with its own tooling; pulling from a
remote server is not built, and would come back as its own decision.

## 14. Open questions / future

- Growing-file / while-recording ingest (edit-while-ingest) — Post-v1.0.
- Live stream ingest (SRT/RTMP/RIST) breadth and hardware SDI capture matrix.
- Pre-ingest virus/content scanning hook for untrusted upload sources.

---
_Related: [HSM](hsm.md) · [MTS](mts.md) · [MAM](mam.md) ·
[Messaging §Ingest](../04-messaging-and-data.md#ingest)._
