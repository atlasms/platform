# MTS — Media Transcoding System — Service Specification

> FFmpeg-based transcoding to configured profiles; the canonical scale-to-many service. Summary
> card: [Service Catalog §MTS](../03-service-catalog.md#mts--media-transcoding-system). Template:
> [services/README](README.md#spec-template).

## 1. Purpose & boundaries

MTS turns accepted media into the **rendition set** other parts of Atlas need: proxy, broadcast
(hi-res), thumbnail, VTT scrub filmstrip, and hover preview — plus any channel/type-specific
profiles. It is **queue-driven and elastic**: workers scale up with queue depth and drain away
when idle. The heavy compute is FFmpeg (+GPU); the Node service **supervises** it.

**In scope:** consuming transcode commands; running FFmpeg per profile; producing renditions +
per-rendition checksums; progress/completion/failure events; profile presets; GPU acceleration
where available; server-side **editor render** jobs.

**Out of scope:** where inputs/outputs live ([HSM](hsm.md) provides paths and stores bytes);
what to encode-and-when ([BMS](bms.md)/[RIM](rim.md) decide); metadata ([MAM](mam.md)).

## 2. Requirements covered

- [FR-MTS-1…8](../../requirements/05-functional-requirements.md#transcode) — FFmpeg transcode to
  profiles; proxy+thumbnail at ingest; broadcast + VTT + hover renditions; per-rendition
  checksum; progress/completion events; elastic scaling on queue depth; per-channel/type
  profiles; optional GPU.
- Renders [FR-EDT-2](../../requirements/05-functional-requirements.md#editor) editor output
  server-side.
- NFR: [NFR-PERF-4](../../requirements/06-non-functional-requirements.md#performance) (proxy+thumb
  < 3 min for 10-min HD, 1 GPU worker), [NFR-PERF-5](../../requirements/06-non-functional-requirements.md#performance)
  (±15% linear scaling to 20 workers).

## 3. Domain model

| Entity | Key fields | Store |
|--------|-----------|-------|
| **TranscodeJob** | id, assetId, channelId, presetIds[], inputRef, outputRefs[], state, attempts, node | Queue + relational |
| **Preset/Profile** | id, channelId?, mediaType, target (codec/res/bitrate/container), rules | Relational (config) |
| **RenditionResult** | jobId, kind, path, checksum, size, duration, codecInfo | Relational (then handed to MAM/HSM) |
| **WorkerLease** | jobId, workerId, heartbeatAt | Cache (visibility timeout) |

### 3.1 Job state machine

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Running: worker leases job
    Running --> Running: progress %
    Running --> Completed: all renditions + checksums OK
    Running --> Failed: FFmpeg error / timeout
    Failed --> Queued: retry within max attempts
    Failed --> DeadLetter: attempts exhausted
    Completed --> [*]
```

## 4. Public API

> **Contracts:** REST → [OpenAPI stub](../openapi/mts.yaml) · events → [payload schemas](../schemas/).

Deliberately thin — MTS is queue-driven, not user-facing:

| Method | Path | Purpose | Authz |
|--------|------|---------|-------|
| `POST` | `/jobs` | Enqueue a transcode (normally from BMS/RIM, not users). | Service |
| `GET` | `/jobs/{id}` | Job status/progress. | `asset:read` / service |
| `GET/POST` | `/profiles` | Manage transcode profiles per channel/type. | `config:admin` (read: `config:read`) |
| `GET/PUT` | `/profiles/{id}` | Read or replace one profile; `enabled: false` retires it — never deleted. | `config:admin` |
| `GET` | `/workers` | Current worker topology (for dashboards). | ops |

## 5. Messaging

- **Consumes (commands/events):** `transcode.job.create` (cmd — assetId, preset, in/out; from
  BMS/RIM — a BMS transcode step issues this command), `ingest.accepted` (auto proxy+thumb),
  `editor.render.requested` (cmd — flatten an edit timeline; from the
  [media editor](media-editor.md)).
- **Emits:** `transcode.started` (jobId, assetId), `transcode.progress` (jobId, pct — **best-
  effort**, drives progress bars), `transcode.completed` (assetId, renditions[] + checksums —
  consumed by MAM + HSM), `transcode.failed` (assetId, error — to Notifications/BMS).
- **A command is answered under its own correlation id** (EP-22.4): the job keeps the command's
  `correlationId`, and its `transcode.completed`/`failed` carry it back — how BMS's completion router
  finds the waiting step. A WELL-FORMED command MTS cannot honour (an unknown preset, an input outside
  the work root, an HSM input with no HSM configured) is answered `transcode.failed` at once —
  `error.code: COMMAND_REFUSED`, no `jobId`, with the seen-mark, acknowledged — rather than retried
  into the dead-letter queue: retrying a refusal changes nothing, and the issuer would wait out its
  timeout. Only a message that is not a command at all (not an envelope, off its schema) still goes
  to the DLQ, having nobody to answer. The input is `inputPath` (under the work root) or `inputFile`
  (`{ kind, variant? }`, the asset's file in HSM, fetched at run time) — exactly one, over the broker
  as over HTTP.
- **`editor.render.requested` is a job too** (EP-26.6, §13): its answers carry `editProjectId`, and
  its `assetId` is the asset the render becomes, not the source.

See [Messaging §Transcode](../04-messaging-and-data.md#transcode).

## 6. Key flows

### 6.1 Ingest-triggered rendition set

```mermaid
sequenceDiagram
    participant RIM
    participant Q as Broker queue
    participant W as MTS worker
    participant HSM
    participant MAM
    RIM->>Q: transcode.job.create (proxy+thumb)
    W->>Q: lease job (queue group)
    W->>HSM: resolve input path
    W->>W: FFmpeg → proxy, thumbnail (progress events)
    W->>HSM: write outputs + checksums
    W->>MAM: transcode.completed (renditions[])
```

### 6.2 Elasticity
Workers are a **scale-to-many** deployment driven by **queue depth** (KEDA or equivalent):
scale out when the backlog grows, scale in when it drains
([FR-MTS-6](../../requirements/05-functional-requirements.md#transcode)). Each worker leases a
job with a **visibility timeout + heartbeat**; a dead worker's job returns to the queue for
another to pick up (at-least-once → idempotent output naming prevents duplicates).

**Decided 2026-10-12 (EP-29.2): KEDA, optional.** When the chart's MTS autoscaling is enabled and
KEDA is installed in the cluster (the offline bundle can carry it), the chart renders a KEDA
`ScaledObject` for MTS over the job table's depth, between a minimum and a maximum replica count;
without KEDA, MTS runs the fixed `replicas.mts` it has today. MTS itself holds **no** Kubernetes
permissions — a service that can patch Deployments is a wider grant than any service has. Scale-in
relies on what EP-16.6 built: a terminated worker drains, its job requeued with the attempt
returned. Which KEDA trigger reads the depth (a Postgres query, or the Prometheus metric when the
observability overlay is on) is EP-29.3's.

**As built (EP-29.3): KEDA's `metrics-api` trigger, reading MTS.** `GET /scaling/depth` (internal,
unauthenticated like the probes, [mts.yaml](../openapi/mts.yaml)) answers
`{ depth, queued, running }` — jobs a worker could lease now (queued, or failed with their retry
due) plus jobs running — in one indexed count. The trigger was chosen over the other two because
it needs nothing extra: a `postgresql` trigger would hand KEDA database credentials, and the
Prometheus one would make autoscaling depend on the observability overlay. Counting the running
jobs is deliberate: the target is `jobsPerReplica` (default 1 — a pod runs one job), so a pod busy
with the last job is still wanted, and the queue emptying does not scale in under it.

In the chart ([`infra/helm`](../../../infra/helm/README.md#autoscaling-mts)): `autoscaling.mts`
(`enabled`, `minReplicas` ≥ 1, `maxReplicas`, `jobsPerReplica`, `scaleDownStabilizationSeconds`),
effective only where the cluster serves `keda.sh/v1alpha1/ScaledObject`. Then the chart renders
the `ScaledObject` AND drops `replicas` from the Deployment, so exactly one of them owns the count
and an upgrade never resets KEDA's; without KEDA, `replicas.mts` stands and NOTES says why. The
minimum is at least 1 because MTS serves both the API that enqueues jobs and the endpoint KEDA
reads — at zero nothing could wake it. Scale-out is immediate; scale-in waits out the window
(300 s) and then removes a pod a minute, because a removed pod's running job drains back to the
queue and restarts elsewhere. Kubernetes counts pods added within the same minute against that
limit, so a window shorter than a minute can drop several at once (seen in kind with 30 s). The
offline bundle carries KEDA with `--with-keda <version>`
([offline-bundle](../../operations/offline-bundle.md)). Proved in kind against KEDA 2.21.1: 30
proxy jobs took MTS from 2 pods to the maximum within one HPA sync, and back to the minimum once
the queue drained.

### 6.3 Editor render
The Studio editor's operations (trim/merge/titles/overlay/audio/image —
[FR-EDT](../../requirements/05-functional-requirements.md#editor)) compile to an FFmpeg/filter
graph rendered here server-side; output lands on the Import page as a new asset version.

## 7. Dependencies

- **FFmpeg (+NVENC/QSV/VAAPI)** — the encoder; **GPU** optional.
- **HSM** — input/output byte paths (never direct storage).
- **Broker** — command queue + events.
- **MAM** — receives rendition results.

## 8. Scaling & performance

- The **canonical elastic service**: stateless workers, queue-group load balancing, autoscale
  on depth. Linear throughput to ~20 workers within ±15%
  ([NFR-PERF-5](../../requirements/06-non-functional-requirements.md#performance)).
- **Language is nearly irrelevant to throughput** here — the work is in FFmpeg/GPU as a
  subprocess; Node just spawns, parses progress, and manages lifecycle. No native escape hatch
  needed.
- Proxy+thumb for a 10-min HD file in **< 3 min on one GPU worker**
  ([NFR-PERF-4](../../requirements/06-non-functional-requirements.md#performance)).
- **Cloud burst** allowed only in connected deployments; air-gapped runs on local workers
  ([FR-PLat-8](../../requirements/05-functional-requirements.md#platform)).

## 9. Failure modes & degradation

| Failure | Effect | Mitigation |
|---------|--------|-----------|
| All workers down | Transcode backlog; **blocks "ready"** (critical path) | Autoscale + alerts; ingest continues, renditions catch up. |
| FFmpeg failure on a file | That job fails | Retry with backoff; DLQ + `transcode.failed` → notify/BMS after max attempts. |
| Worker dies mid-job | Job orphaned | Visibility timeout returns it to the queue; idempotent output naming. |
| GPU unavailable | Slower CPU transcode | Fall back to CPU profiles; scale wider. |

## 10. Security & data sensitivity

- Workers hold no storage credentials — I/O via HSM.
- Media content may be sensitive/embargoed; workers run in the trusted network; outputs
  checksummed and handed to HSM.
- FFmpeg command construction is **input-sanitized** (no shell injection from filenames/metadata).

## 11. Configuration

Profiles per channel/media type (codec/resolution/bitrate/container); the default rendition set;
GPU vs CPU selection + concurrency per worker; autoscale thresholds (queue depth, min/max
workers); retry/backoff + max attempts; cloud-burst enable (connected only).

### 11.1 The profile registry (EP-16.6) — decided

Transcode profiles are a **Tier-1 registry**
([configuration §2.2](../configuration-and-reference-data.md#22-tier-1--registries-the-important-middle)):
the code owns the FFmpeg runner and a **parameter grammar**; an administrator owns the catalogue.

- **Authority is `config:admin`**, scoped by level (configuration §8) — a channel administrator
  writes that channel's profiles; only an unscoped grant writes a platform-wide one (no
  `channelId`). Reading needs `config:read`. This replaces the `transcode:admin` this document
  once named: that permission was in no catalogue and no role, and configuration §8 lists the
  per-area grants that stay finer-grained — transcode is not among them.
- **A profile is a STRUCTURED target, never raw FFmpeg arguments**: a `RenditionKind` (Tier 0 —
  a write naming a kind the code does not declare fails), a container, a video target (codec,
  frame size and fit, frame rate, scan, chroma, bit rate or quality, GPU encoder) and an audio
  target. MTS compiles it to arguments from an allowlist. Raw arguments in an admin-editable field
  would let a profile add an input (`-i /etc/…`), change the muxer or write a side file anywhere
  the process can — an admin page is not a place to hand out a shell.
- **Resolution** when a job names a preset id: the channel's profile of that id, then a
  platform-wide one, then the built-in preset. So `broadcast` can be redefined per channel — a
  house frame rate and 1080i — without the built-in changing for anyone else.
- **Disabled, never deleted**: `enabled: false` hides a profile from new jobs; an enqueue naming
  it is refused. A job resolves its presets when it RUNS, so an edited profile applies to jobs
  still queued, as a re-run would.
- **GPU with CPU fallback**: a profile may ask for an NVENC or QSV encoder. Whether the node can
  actually use it is tested once per process with a one-frame encode (a build that LISTS
  `h264_nvenc` on a node without the card is the common case); if not, the job encodes on the
  CPU and says so in its rendition — mts.md §9's fallback, made visible.
- Every write is audited (`entityType: transcode-profile`) in the transaction of the change.
- **Studio** edits it in the Admin panel's Transcode profiles view: the structured form, MTS's 422
  placed under the field each rule names, a 409 offered as a reload rather than retried, and
  "Redefine for this channel" on a platform profile a channel administrator cannot write.
- **Scaling** is a replica count (EP-16.6, #145). Each pod leases one job at a time from the
  queue table; the work area is per-pod scratch (an `emptyDir` with a size limit) since HSM holds
  every input and rendition. The dev overlay runs two workers so smoke proves they share the queue,
  staging two behind a PDB, and the Helm chart has `replicas.mts` and `scratch.mts`. What makes N
  workers safe is the **lease**:
  - every write a worker makes to a job it holds — progress, completion, failure, a drain's requeue
    — is compare-and-set on the lease identity (`workerId` + `startedAt`, written at lease time),
    not on the state alone: a job swept from a slow worker and leased by another is `running` again,
    and the first worker's late completion must not land on the second's lease;
  - a **heartbeat** (`heartbeatMs`, 60 s) touches the held row through the phases FFmpeg reports
    nothing in — fetching a master from HSM, hashing, pushing renditions — so the sweep (5 min) never
    takes a live job; a beat that finds the lease gone abandons the job;
  - the sweep requeues only the row it judged stale (`updatedAt` in the guard), so a beat between
    its read and its write wins.
  Without HSM (no `ATLAS_HSM_INTERNAL_KEYS`) renditions stay in the pod's scratch and are lost at
  its restart; MTS says so at startup.

## 12. Observability

- **Metrics:** queue depth, jobs running/completed/failed, per-profile transcode duration,
  realtime factor, GPU/CPU utilization, worker count, retry/DLQ rate.
- **Logs:** per-job FFmpeg invocation + result; failure stderr (sanitized).
- **Traces:** correlation id from ingest/BMS through render to `transcode.completed`.

## 13. Implementation notes

- **Node.js + NestJS orchestrator** over **FFmpeg** subprocesses (`child_process`/`execa`);
  parse FFmpeg progress (`-progress`) into `transcode.progress` events. Workers are a separate,
  autoscaled deployment consuming the queue group. `fluent-ffmpeg` optional for graph building;
  prefer explicit args for control.
- Idempotent, content-addressed output paths so retries/duplicates converge.

### 13.1 As built — EP-16 first slice (the decisions that differ from the sketch above)

Details and reasons: [`apps/mts/README.md`](../../../apps/mts/README.md).

- **NestJS on the Fastify adapter (ADR-0014, #736)**, inside `@atlas/service-nest`'s shell: `MtsApi`
  resolves the caller, and `ScalingController`, `JobsController` and `ProfilesController` serve the
  stub's operations (`/workers` is not built yet), held to [`mts.yaml`](../openapi/mts.yaml) by a test.
  It was generated as bare Fastify by `nx g service` and ported.
- **The queue is a table.** `transcode.job.create` becomes a `queued` row (with its seen-mark and
  audit, one transaction) and is acked at once; workers lease rows by compare-and-set. A job that
  lived only as an unacked message could not be read by `GET /jobs/{id}`, counted or resumed, and
  an encode inside the message handler outlives any sane ack deadline.
- **The worker runs in the service's pod**, one job at a time — scaling is more pods (§8), not a
  second deployment; the replica count is a deployment's choice (§11, EP-16.6).
- **Retries by cause**: a refusal of the input dead-letters at once, a tool/machine fault backs off
  (30 s doubling) and dead-letters after 3 attempts, a drain requeues with the attempt returned.
  `transcode.failed` only when the platform gives up.
- **Progress is a Progress message, not an Event** (EP-16.4): `transcode.progress` on
  `live.<channel>.transcode.progress`, core NATS, outside the durable stream — never stored,
  replayed or audited (messaging §1.1) — throttled to about one per job per second; and `percent`
  on the job row for anyone who polls. Never through the outbox: a per-tick message there would
  cost what a domain event costs and be hash-chained into the audit log once per tick.
- **A percentage is 0–100, and FFmpeg's own numbers are not** (#718). `out_time_ms` is
  microseconds despite its name, and an encoder that reorders frames (x264's B-frames, the proxy)
  can start its output a frame BEFORE zero, so the first block says `out_time_us=-40000`. That is
  read as 0, not -1.3%. `progressReader` in `transcoder.ts` does the parsing, buffers a line split
  across two pipe chunks, and is tested on FFmpeg's exact lines rather than on whatever one real run
  happens to print.
- **Outputs are named by job and preset** (`renditions/<jobId>/<preset>.<ext>`), which gives the
  convergence this section asks of content addressing without hashing a file before it exists.
- `inputPath` must resolve inside MTS's own work root — per-pod scratch, so only the sample clip
  the dev overlay renders into EVERY pod's scratch is ever such an input; real inputs come from
  HSM (`inputFile`).

### EP-14.7 — renditions go to HSM ([ADR-0009](../../adr/0009-hsm-storage-and-placement.md))

With `ATLAS_HSM_INTERNAL_KEYS` set, every rendition is pushed to HSM as it is produced — signed over
the checksum MTS computes anyway — and the rendition's `path` in the job and in
`transcode.completed` is HSM's key; the local output is removed. A job may name its input as the
asset's file in HSM (`inputFile: { kind, variant? }`), fetched to scratch at run time, hashed on the
way in and compared with HSM's digest. HSM being away is a tool fault — retried. The work area is
scratch now, per pod — and since EP-16.6 MTS runs as many replicas as a deployment asks for.

### EP-29.4 / EP-29.5 — the VTT scrub filmstrip and the hover preview

Two more built-in presets ([`preset.ts`](../../../apps/mts/src/preset.ts)), both `requires: video`,
completing the default rendition set (FR-MTS-3).

- **`hover-preview`** (EP-29.5) is an ordinary single-file preset: a short (≤ 6 s), 180p, muted,
  CRF-30 H.264 clip — the "short low-bitrate clip shown on mouse-over" of the glossary. A
  first-few-seconds segment, not a whole-video montage, which would need duration-dependent args for
  a marginal gain; it flows through the normal `produce` path and is one rendition of kind
  `hover-preview`, no variant.
- **`filmstrip`** (EP-29.4) is the one preset that produces **two** files: a sprite sheet and the
  WebVTT that indexes it. It is kind `vtt-filmstrip` in **two variants** — `sprite` (the image) and
  `cues` (the `.vtt`) — the pair the FileRef key `(assetId, kind, variant)` already distinguishes
  ([data-model §1.5](../data-model.md)); the `variant` field on `Rendition` (EP-29.4, a `common`
  `$def`) is what carries it on `transcode.completed`, and MAM's mirror writes a row per variant.

  Geometry is **computed from the input's duration**, not static: one thumbnail per interval, the
  interval stretched so a long film never exceeds `maxThumbs` (100), at most 10 cells across, each a
  fixed 160×90 letterbox. FFmpeg's `tile` filter packs the sprite (`filmstrip.ts` → `filmstripFilter`);
  the SAME plan writes the cues (`filmstripVtt`), so the `#xywh=` rectangles cannot drift from the
  image — a real-binary test asserts the sprite's pixel size equals `(columns·cellW)×(rows·cellH)`.
  The cues reference the sprite by a relative name (`filmstrip.jpg`), the convention a scrub player
  resolves beside the VTT; the file layer serves the sprite there. A filmstrip whose duration cannot
  be read is a **refusal** of the input (like a thumbnail of audio), not a retry.

  Both files are checksummed and placed through the one `placeRendition` path, so the sprite, the
  cues and every ordinary output reach HSM the same way. Neither is in `FIRST_RENDITIONS`: like
  `broadcast`, they are produced when named (a profile, a workflow step), not automatically at ingest.

### EP-26.6 — rendering an edit decision list

The media editor's render ([media-editor.md §5.1](media-editor.md#51-the-render-as-decided-in-building-it-ep-266--ep-267)).
`editor.render.requested` (from MAM) becomes a **job like any other**: the same queue row, lease,
heartbeat, progress, retry and dead-letter. What makes it a render is its `render`: the source asset,
the media kind and the clips (`src/render.ts`, pure).

- **Whose asset.** The job's `assetId` is the asset the render BECOMES: the command's
  `outputAssetId`, minted by MAM. So `transcode.progress`, `transcode.completed` and
  `transcode.failed` all carry the id Studio already holds. The source is fetched from HSM as the
  **source** asset's file named by the clips' `renditionRef` (`original`, `broadcast`, `proxy`,
  optionally `kind/variant`), under the job's channel (#577) like every fetch.
- **The FFmpeg shape.** One input per clip, input-seeked (`-ss in -t (out−in) -i source`), joined by
  the `concat` filter, with the output profile's `-vf` folded into the graph after the join and its
  encoder arguments unchanged. Input seeking is accurate on a re-encode and decodes nothing before
  the in-point. A real-binary test cuts at 6.04 s on a GOP-50 source and checks by PSNR that every
  boundary frame is the source frame it should be, not a neighbour. Audio is carried only when the
  source has an audio stream (`Transcoder.hasAudio`, an ffprobe of the streams); an audio render
  of a silent source is a refusal of the input.
- **The output** is placed in HSM as the new asset's **`original`** (`producedBy: editor`, the
  profile recorded), and `transcode.completed` carries `editProjectId`. Every rendition now names
  its container (`Rendition.fileType`, the preset's extension), because HSM's path names none and
  MAM makes an asset's `fileType` from it. In the SAME transaction, the new asset's first renditions
  are queued from that original (`FIRST_RENDITIONS` by media kind, as for an ingest), so it gets a
  proxy and thumbnail of its own.
- **Refused at once, answered** (as `transcode.job.create`'s refusals are, EP-22.4):
  `transcode.failed` with `editProjectId` and `COMMAND_REFUSED`, for a render v1 cannot carry out.
  That covers a photo, clips from two files, a `renditionRef` that is not a media file, a transition
  or filter outside the Tier-0 sets or one the media cannot take (EP-26.5), an output profile that
  makes a still or a filmstrip or needs the other
  media kind, and no HSM. A render that fails at run time (the source not in HSM, FFmpeg) is retried
  like any job, and its final `transcode.failed` names the project too.

### EP-26.5 — transitions and filters in a render

The set is Tier 0 ([media-editor.md §5.3](media-editor.md#53-transitions-and-filters-as-decided-in-building-them-ep-265)).
Each name compiles to a FIXED FFmpeg graph in `render.ts` (`TRANSITION_XFADE`, `FILTER_GRAPH`); a
request can never carry raw FFmpeg.

- A clip's **filters** run first, on its own streams: `hue=s=0`, `eq=…`, `gblur`, `unsharp`, a
  sepia `colorchannelmixer`, and `volume=0` for `mute`.
- A timeline with only cuts is the one n-way `concat` it was before 26.5.
- A timeline with a **transition** is joined **pairwise**, left to right. Where a clip has a
  transition, the picture gets `xfade=transition=…:duration=d:offset=(length so far − d)` and the
  sound gets `acrossfade=d=d`; where it doesn't, a two-way `concat`.
- So the timeline is shorter than its clips by the sum of the overlaps, and `timelineSec`, which
  measures progress, says so.
- A real-binary test renders three clips with a dissolve, a dip to black, grayscale and mute: the
  output is exactly 6 s − 2 × 0.5 s, grayscale on the first clip's frames (signalstats saturation
  ≈ 0) and colour on the second's. The command is refused when it breaks §5.3's rules, the same as
  MAM's save.

### EP-26.3 — the editing proxy

The media editor's proxy ([ADR-0011](../../adr/0011-editing-proxy-scrubbing.md)) is a built-in
preset, **`edit-proxy`**: kind `proxy`, **`variant: edit`**. It is a second proxy beside the browse
proxy, told apart by the FileRef key `(assetId, kind, variant)`. Presets can now carry a variant,
and the job passes it to HSM and onto the rendition. The encoding is H.264 High at CRF 23, 720p
at most, the **source's frame rate** (the proxy's frames ARE the edit grid), AAC, `+faststart`.
The GOP is **closed and fixed at 12**: `-g 12 -keyint_min 12 -x264-params scenecut=0:open_gop=0`,
so a seek anywhere decodes at most 11 frames. A real-binary test checks a keyframe at every 12th
frame and nowhere else, at 25/1. It is in `FIRST_RENDITIONS` for video (`proxy`, `edit-proxy`,
`thumbnail`), so every video, and every video render, is editable from ingest. That costs one
more rendition at about the browse proxy's size (~9% more bytes than a long GOP).

**EP-26.4: the rate is recorded.** Every moving rendition (not a still) is probed after it is
written for its video stream's `avg_frame_rate` (`probeOutput`, ffprobe's `num/den` →
fps, unrounded; `0/0` or no video stream is none). It goes out as `Rendition.frameRate` and in
HSM's `technical`. Measured on the OUTPUT, because a profile may conform the rate. For the editing
proxy it is the editor's frame grid (ADR-0011 point 5), and a real-binary test reads 25 back
from a 25 fps proxy.

**EP-31.6: and so is the rest of what the file is.** The same probe records the picture's width,
height, aspect and scan (`progressive`), the length of the picture (not of the longest track) and
`audioTracks`, the channels of each audio track, in HSM's `technical`, with the `fileType` MTS wrote
(HSM's own path names no format). That is how a playlist
describes the broadcast file to the playout ([doc 14 §4](../../integrations/14-playout-mcrlist-format.md#4-how-atlas-populates-it)).
What the file does not state is absent, never guessed: a scan ffprobe calls `unknown` is no scan,
and send-to-air refuses that file by name.

### EP-15.5 — the first renditions of an ingested asset

MTS consumes `ingest.accepted` and queues the asset's first renditions from its `original` in HSM:
`proxy` + `thumbnail` for video (and since EP-26.3 the `edit-proxy`), `audio-proxy` for audio, `thumbnail` for an image, nothing for a
file the probe could not describe (`FIRST_RENDITIONS`). One job, its input an `inputFile`, its
seen-mark in the transaction. Without HSM configured there is no input to read and the event is
acknowledged with nothing queued. BMS takes this decision over when it exists — a workflow's first
transcode step; until then it is the platform's default for every channel.

## 14. Open questions / future

- Per-scene/segment parallel transcode for very long files.
- HDR/loudness (EBU R128) normalization profiles.
- Editor render farm isolation vs. sharing the ingest transcode pool under load.

---
_Related: [RIM](rim.md) · [HSM](hsm.md) · [MAM](mam.md) ·
[Messaging §Transcode](../04-messaging-and-data.md#transcode)._
