# Changelog — `@atlas/contracts`

The contract surface is **the package's exports AND the schemas it loads at runtime** from
[`docs/architecture/schemas/`](../../docs/architecture/schemas/) — a field renamed in a payload
schema breaks a consumer exactly as a renamed export does, so both are versioned here. The format is
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/); the versions are
[Semantic Versioning](https://semver.org/spec/v2.0.0.html), and while the major is `0`, a **minor**
bump is the breaking one (semver §4) — say so with a **Breaking** line.

What goes where (EP-02.6):

- **Breaking** — a field or event removed or renamed, a required field added, an enum value removed,
  an export's signature changed. Minor bump while `0.x`; major afterwards.
- **Added** — a new event, field, `$def`, export. Minor bump.
- **Changed / Fixed** — a description, a looser constraint, a bug in a validator. Patch bump.

CI refuses a pull request that touches `libs/contracts/src/` or a `*.schema.json` without touching
this file (`scripts/check-changelog.mjs`). The version in `package.json` moves when
`[Unreleased]` becomes a release — the consumers pin nothing yet (`"*"` in the workspace), so a
release is a statement of what changed, not a deploy step.

## [Unreleased]

### Added

- **A bulletin handed over, and Scheduling's answer** (EP-38.6; newsroom.md §6.1): new events
  `rundown.placed` and `rundown.refused`. **Breaking:** `rundown.ready` now requires what Scheduling
  needs (`rundownVersion`, `title`, `date`, `start`, `durationSec`, `clips`, `by`). Nothing emitted or
  read it before this story.
- **Wires** (EP-38.5; newsroom.md §6.3): new event `wire.received`. `feed.item.received` may have the
  `targetType` `wire`, with `mappedWireId`, and carries `feedName` for either type. `story.updated`
  carries `wireId`. All additive.
- **How long an asset is, when that changes** (EP-38.4; newsroom.md §13d): `asset.updated` carries
  `durationSec` when `changedFields` names it, as it does `expiresAt`. Optional, additive.
- **What was written in a script, and who is in it** (EP-38.3; newsroom.md §6.2): `story.updated`
  carries `scriptVersion` and `paragraphIds` when a paragraph changed. New live event
  `story.presence`. All additive.
- **Whose a story is, and why it came back** (EP-38.2; newsroom.md §13b): `story.updated` carries
  `slug`, `assignee` and, on the change that sent it back to Writing, `reason`. Notifications tells
  the assignee from it. All optional, all additive.
- **What Newsroom says of a rundown and a story** (EP-38.1; newsroom.md §5): `rundown.updated` and
  `story.updated` carry `version` and, when it is gone, `deleted`. `rundown.updated`'s `state` is the
  closed set `draft`, `ready`, `onair`, `done`. Nothing emitted either event before this story.
- **A setting descriptor may be `writersOnly`** (#829; configuration §2.4, §8): a stored value is
  shown only to a caller who may write the level it is stored at, and is `redacted` to the rest.
  Optional, additive.
- **`playout.export.failed`** (EP-31.7; hsm.md §13f): a schedule did not reach its control room, with
  the reason. `playout.export.completed` carries `exportId`, `sizeBytes` and `durationSeconds`, and
  `schedule.sent-to-air` carries `exportId` and `version`. All new fields are optional.
- **What a playlist needs to know of a file** (EP-31.6; doc 14 §4): `TechnicalMetadata` declares
  `audioTracks`, the channels of each audio track, `progressive`, and `fileType`, the container as a
  file extension. MTS records them, with the picture's size and aspect, on every moving rendition.
  All optional, all additive.
- **Which copy a checksum event is about** (EP-36.5; hsm.md §13d): `checksum.verified` and
  `checksum.mismatch` carry `fileId`, `variant`, `targetId`, `tier` and `replica`. Both are emitted
  from now on; until this story HSM only raised the alert. All optional, all additive.
- **What tiering reads** (EP-36.3; hsm.md §13d): `schedule.updated` carries `media`, every item that
  airs a media at any level; `asset.approved` and `asset.updated` carry `allowedBroadcastCount`; the
  File's `storage` has `since`, when its bytes came to where they are. All optional, all additive.
- **A restore's facts** (EP-36.1; hsm.md §13d): `restore.completed` carries `requestedBy`,
  `fileCount`, `sizeBytes`, `etaSeconds` and `durationSeconds`. It is emitted once per restore
  request, when every file asked for is online. All optional, all additive.
- **`ingest.rejected` carries `sourceKind`** (EP-41.1; logging-analytics §6.2), as
  `ingest.accepted` does, so the ingest report can say which way in the refused files came.
  Optional, additive.

- **The web connector's data** (EP-37.10 part 1; integration-feeds §13.19): `taxonomy.updated`
  carries `web`, the web publishing profile fields a category sets (EP-37.3's ten and `webTarget`);
  `schedule.updated`'s programmes carry an airing's `webTitle`, `webSummary` and `webDescription`;
  `common` gains the Tier-0 `$defs` `WebState` and `SendTrigger`. All optional, all additive.

- **`PublishKind` gains `feed`** (EP-37.6; integration-feeds §13.18): `publish.completed` and
  `publish.failed` for an outbound feed's PUSH of a custom document. An EPG feed's push is `epg`, as
  before. Additive: a consumer that switches on the kind sees one value more.

### Changed

- **The workflow palette names each command's input fields, and schema refusals are worded for a
  person** (EP-23; DSL §12.2): `choices.commands[].input = { fields, required }` from the command's
  payload shape, and a SCHEMA issue names its step (and carries `stepId`) instead of the validator's
  bare text. Additive.

- **`recording.segment.completed`'s `tcIn`/`tcOut` are filled** (EP-39.3; rim.md): the time of day
  of the file's first and last frame in the recorder's zone, at the file's probed frame rate,
  non-drop-frame at the nominal rate. The fields existed and were never set; absent when the
  frame rate cannot be read.

### Fixed

- **`ulid()` is monotonic within a process** (#753; traps-services): an id minted in the same
  millisecond as the last one is the last one's random part plus one, so ids of one millisecond
  sort in minting order — an `ORDER BY <time>, id` tie-break now means what it says (MAM's verdict
  history listed two verdicts of one millisecond at random). Ids stay unique and schema-valid;
  nothing else changes.

### Breaking

- **A workflow's `scope` has no `usage`** (EP-34.3; bms.md §13k/§13o, decided 2026-12-06): no asset
  carries a usage, so a flow scoped by one could never be selected. `workflow-definition` refuses
  it; BPMN import ignores an older file's `atlas:usage`.

- **`outputAssetId` is required on `editor.render.requested`** (EP-26.6): the id of the asset the
  render becomes, minted by MAM when the render is requested (media-editor.md §5.1). MAM is the only
  producer and MTS the only consumer, and both change in the same release; a command without it
  is now off its schema.

### Added

- **`schedule.updated` carries the schedule's programmes** (EP-37.8; integration-feeds §13.9,
  decided 2026-12-08 — events carry the EPG's data): `broadcastDate`, `timezone` and `items`, every
  top-level media and live item with its times, media, title, category and episode. Additive;
  `liveItems` stays for RIM.
- **`taxonomy.updated` carries a category's own EPG fields** (EP-37.8): `epg` — `showInEpg`,
  `epgTitle`, `epgDescription` as the node sets them, for a consumer that resolves them itself.

- **`asset.approved` carries `keepDuration`** (EP-28.7; data-model §2.7, decided 2026-12-10):
  the asset's keepDuration as its category chain resolves it at approval — MAM's hand-over to HSM,
  whose tiering (EP-36) acts on it. Absent when the chain sets none.

- **`schedule.updated` carries `version` and `liveItems`** (EP-39.4; rim.md, scheduling.md §13c): the
  schedule's version after the change and its top-level live items as `{ itemId, start, end }` —
  the whole set, so the list replaces what a consumer knew. RIM records them for recorders that
  follow the schedule. Optional, additive.
- **`taxonomy.updated` carries `version`** (EP-34.3): a category's own version after the change, so
  a consumer keeping categories' paths (BMS) applies a change only over an older one. Optional.
- **`ingest.accepted` carries `categoryId`** (EP-34.2; rim.md §13a, mam.md §13ag): the category the
  upload, watch folder or recorder named — checked with MAM at intake (`mam-read-keys`), so MAM files
  the asset there and BMS selects the flow by it. Optional and additive: absent, the asset is
  uncategorized, as before.
- **`workflow.task.escalated`** (EP-34.6; bms.md §13n, notifications.md §13h): BMS announces a human
  step's escalation once per task — `taskId`, `workflowInstanceId`, `stepId`, `action`, `to?`
  (`{ kind, id }`), `assetId?`, `at`. Notifications notifies the target, else the assignee. A new
  event; nothing changes for existing consumers.
- **`feed.item.received` carries the item** (EP-32.5; integration-feeds.md §13.4): `runId`, and
  `fields` — the mapped values by target, lookups as `{ lookup, label }` for MAM to resolve. Additive:
  the stub had no producer or consumer. `itemId` is now bounded (512) and documented as the item's
  identity in its feed; `mappedAssetId` is the id MAM creates the asset under.
- **`feed.item.rejected`** (EP-32.5): MAM could not create the asset a `feed.item.received`
  described — every problem, with the feed, run, item and the asset id it would have had. Committed
  with MAM's seen-mark; consumed by the delivery log (EP-32.6).
- **`Rendition.frameRate`** in `common.schema.json` (EP-26.4): the frames per second MTS measured on
  a video rendition, unrounded. It is the editing proxy's edit grid, which ADR-0011 says is recorded
  with the proxy; the Studio player maps a frame as `floor(mediaTime·fps)` from it. Optional, absent
  on a still or audio.
- **`$defs/Transition`** (`dissolve`, `fade-black`, `wipe-left`, `wipe-right`) and **`$defs/ClipFilter`**
  (`grayscale`, `sepia`, `brighten`, `darken`, `contrast`, `blur`, `sharpen`, `mute`) in
  `common.schema.json` (EP-26.5): the media editor's Tier-0 sets, each value an FFmpeg graph MTS
  implements (media-editor.md §5.3). `editor.render.requested`'s clips now `$ref` them, which
  **tightens** `transitionIn` and `filters` from any string to the set. Only MAM produces the command,
  and it validates against the same set at the save. A clip also gains **`transitionSec`** (0.04–5,
  0.5 when absent).
- **`@atlas/contracts/events`**: the generated event and shared types (`TransitionValues`,
  `ClipFilterValues`, …) on a subpath of their own. That file imports nothing, so it is
  browser-safe, and Studio offers the editor's sets from the same values MAM and MTS validate with.

- **`editProjectId`** on `transcode.completed` and `transcode.failed` (EP-26.6): present only on the
  answer to an `editor.render.requested`. A consumer that ignores it is unaffected. MAM routes
  on it: the completion of a render creates an asset, and its failure fails the project.
- **`fileType`** on the `Rendition` `$def` (EP-26.6): the container as a file extension (`mp4`, `mxf`,
  `m4a`, `jpg`, `vtt`), set by MTS on every rendition it produces. HSM's path names no format, and
  the asset a render becomes takes its `fileType` from its original's. Optional and additive.
- **`transitionIn` and `filters`** declared on `editor.render.requested`'s clips (EP-26.5 renders
  them), and `renditionRef` now says what it names: a file of the source asset by kind.

- **`variant`** on the `Rendition` `$def` (EP-29.4): an optional string disambiguating files of one
  kind, carried on `transcode.completed`'s renditions. A VTT filmstrip is two renditions of kind
  `vtt-filmstrip` — the sprite image (`variant: sprite`) and the WebVTT cues (`variant: cues`) — which
  the FileRef key `(assetId, kind, variant)` (data-model §1.5) already distinguishes; the event could
  not express it until now. Optional and additive: every existing single-file rendition omits it.

- **`inbox.changed`** (EP-25.7): Notifications' PERSONAL event — `recipientUserId`, `kind`
  (`task` / `message` / `notification`, a Tier-0 enum), `id`, `at` — one per person whose inbox a write
  changed, in that write's transaction. The WebSocket service delivers it only to that user.

- **`asset.reviewed`** (EP-24.7): MAM's event for an approval at a workflow review point that does
  NOT approve the asset — `assetId`, `reviewer`, `reviewPointId` (required), `reviewedAt`,
  `createdBy`, `categoryPath`. In `WORKFLOW_EVENTS` and `REVIEW_VERDICTS` (outcome `approved`, by
  `reviewer`); a consumer switching over either list meets a new member.
- **`approving`** (EP-24.7) on a `human-task` config in `workflow-definition`, in the BPMN descriptor
  (`atlas:Assignment approving`, Boolean) and on `workflow.task.created`: which review point's approval
  approves the asset. The validator adds `APPROVING_NOT_REVIEW`, `DUP_APPROVING` and
  `APPROVING_AMBIGUOUS` — a workflow with two review points on parallel paths and neither marked no
  longer publishes. `approvingReviewPoint()` on `@atlas/contracts/workflow` and on a sandbox-safe
  subpath of its own, **`@atlas/contracts/workflow-review`**.

- **`superseded`** (EP-27.6) in `schedule.validated`'s issue `kind` (and Scheduling's `IssueKind`):
  a WARNING on an item whose media has a newer version (`asset.replaced`) — reels are not re-pointed
  automatically (scheduling.md §6.3). A consumer switching over the kinds meets a new value.
- **`asset.replaced` has a producer** (EP-27.6): MAM's `POST /assets/{id}/versions` (mam.md §13t).
  The payload is unchanged; Scheduling consumes it.

- **`$defs/MetadataSource`** (EP-27.5) in `common.schema.json`: `user` / `technical` / `ai`, ranked
  in that order when values meet on one field (mam.md §13u). `asset.updated`'s `source` now `$ref`s it
  — the same three values it listed inline, so no consumer sees a difference; the generated
  `EventPayloads['asset.updated']['source']` names the shared type.

- **`@atlas/contracts/workflow-feel`** (EP-23.6): the FEEL subset checker (`feelProblem`,
  `referencedVars`, `FEEL_ROOTS`, `FEEL_FUNCTIONS`) on a subpath of its own — browser-safe (feelin
  only, no file system), so Studio's FEEL editor runs the checker publish runs. The same exports stay
  on `@atlas/contracts/workflow`.

- `palette()` ANNOTATES each config schema for a property panel (EP-23.5): `x-atlas-type: feel |
duration` where a field was a `Feel` or a `Duration` before inlining, and `x-choices: <key of
choices>` on the field a closed list constrains. Annotations, not `enum` — a draft may hold a
  value the list no longer has. Additive: a validator that ignores unknown keywords (ajv with
  `strict: false`, as the palette test runs it) judges the same.

- **`@atlas/contracts/bpmn`** (EP-23.2): `exportBpmn(def)` and `importBpmn(xml, { channelId })` —
  the workflow DSL to and from BPMN 2.0 with diagram interchange, lifted from
  `reference/bms-workflow` and made lossless for every field the schema holds (step timeouts, error
  paths and compensation on every kind, forms, scope, typed var initials, positions).
  `ImportFailure` (`UNSUPPORTED_BPMN` listing each element, `MALFORMED_XML`); the DI helpers
  (`boundsOf`, `positionOf`, `waypoints`, `placeSteps`). Depends on `bpmn-moddle`; a subpath, so
  nothing else loads it.
- The `atlas:` BPMN descriptor (`docs/architecture/workflows/atlas.moddle.json`) gains `Timeout`,
  `Form`, `Scope` and `Var.description` — additive: every file the previous descriptor read, this
  one reads the same.
- `palette()` in `@atlas/contracts/workflow` (EP-23.1): the designer's palette — one entry per step
  kind with its config schema resolved self-contained and the closed lists its panel may offer.
  Reads `docs/architecture/workflows/palette.json` at runtime (images now copy that directory).

- `asset.approved`, `asset.rejected` and `asset.expired` carry `createdBy` and `categoryPath`, and
  `transcode.failed` carries `requestedBy` (EP-25.5): who Notifications tells, and what that person
  must be able to read to be told. **Breaking** in deployment order: those payloads are
  `additionalProperties: false` and every consumer validates them, so a consumer still on the
  previous contracts (Scheduling, logging, Notifications, BMS) refuses the new events until it is
  upgraded — roll consumers out before MAM and MTS (found on a partly-upgraded kind cluster).

- `asset.expired` is in `WORKFLOW_TRIGGERS` (EP-22.10): a workflow may start on an approval lapsing —
  the `re-review-on-expiry` preset does.

- `workflow.task.resolved` gains `state` (`done` | `cancelled`; absent = done) and `reason` (EP-22.9):
  BMS cancels a workflow's task when its step times out or its run fails. `outcome` is no longer
  required — a cancellation has none. **Breaking** for a consumer that read `outcome` unconditionally.
- `validateDefinition` refuses `retry` on a step that is not a command (`RETRY_NOT_COMMAND`), and
  counts an `onError.transitionTo` target and a `compensation` handler as reachable — an error path
  was called unreachable before.

- `WORKFLOW_TRIGGERS` in `@atlas/contracts/workflow` (EP-22.7): the closed list of events that may
  start a workflow — `ingest.accepted`. `validateDefinition` refuses any other (`UNKNOWN_TRIGGER`).
  **Breaking** for a draft whose start triggers on another event: it no longer publishes.
- `StartConfig.trigger.output` (the workflow-definition schema): maps the triggering event into vars.

- `WORKFLOW_EVENTS` and `REVIEW_VERDICTS` in `@atlas/contracts/workflow` (EP-22.6): the closed list of
  events a wait-event step may wait for, and the two verdict events that resolve a review step.
- `@atlas/contracts/workflow-correlate` (`correlationKeys`): a wait-event's `correlate` read as
  equality keys — a subpath that loads in Temporal's workflow sandbox (FEEL's parser only).
- `validateDefinition` refuses `UNKNOWN_EVENT`, `CORRELATE_SHAPE`, `CORRELATE_FIELD`,
  `REVIEW_TASK_TYPE` and `DUP_REVIEW_POINT`. **Breaking** for a draft with a free-form `correlate`
  (e.g. `= true`) or an unlisted wait-event `event`: it no longer publishes.
- `workflow.task.created.reviewPointId` — a review step's task names its point.
- `workflow.task.resolved` — BMS closes a workflow's task that something other than its completion
  ended (a review's verdict); Notifications consumes it.

- `PrincipalKind` gains `role` (EP-25.1, decided 2026-10-16): a workflow's human step offers a task to
  everyone holding a role, resolved to people when an inbox is read. A consumer that switched on
  `user | group` must handle it.
- `workflow.task.created.assigneeKind` — what `assignee` names (user, group or role). Absent means a
  user, which is what BMS sent before it said.
- `WORKFLOW_COMMANDS` and `commandAnswers()` in `@atlas/contracts/workflow` (EP-22.4): the closed list
  of commands a workflow's command step may issue, each with the events that complete and fail it,
  and `requires` — the authority it exercises, which whoever publishes or activates the workflow must
  hold (a command step carries its publisher's authority, decided 2026-10-16).
- `payloadShape(type)`: an event payload's top-level fields and its required ones.
- `transcode.job.create` takes `inputFile` (`{ kind, variant? }`, the asset's file in HSM) as the
  alternative to `inputPath`, and its description says how it is answered.
- `@atlas/contracts/workflow-types` (EP-22.11): the workflow DSL's TYPES alone (`src/workflow/types.ts`),
  a browser-safe subpath — `@atlas/contracts/workflow` brings the validator, ajv and `node:fs` with
  it. Studio's generated BMS types import `WorkflowDefinition` from it rather than re-deriving the
  domain schema the contract references.
- `workflow.changed` (EP-22.11): BMS emits it whenever the channel's workflow catalog changes —
  `change` (published / activated / deactivated / archived), the `state` after it, `latestVersion`,
  `revision`. Every user's client refreshes its copy of the catalog on it. Both enums are Tier 0.

### Fixed

- The generated payload types read an object schema with no `additionalProperties` keyword as
  CLOSED (`Record<string, never>`); JSON Schema's default is open. `workflow.step.requested`'s
  free-form `params` — the one such field — is now `Record<string, unknown>`, so a producer can put
  something in it (EP-22.3, BMS's first emitter). Only an explicit `additionalProperties: false`
  closes an object. Types only; no schema changed.

### Breaking

- `validateDefinition` (EP-22.4) refuses a command step that issues anything but a command in
  `WORKFLOW_COMMANDS` (`UNKNOWN_COMMAND`), names an input that is not a field of the command or omits a
  required one (`COMMAND_INPUT`), awaits an event that does not answer it (`AWAIT_EVENT`), or sets
  `await.correlate` (`CORRELATE_UNSUPPORTED`). A definition that published before can be refused now —
  BMS checks at publish, so what is already published keeps running. The presets moved with it:
  `simple-approval` no longer has a publish step, and `post-approval-distribution` is refused until
  EP-37 adds the publishing commands.
- `recording.segment.completed` (EP-39; ADR-0007) now describes a recorder's FILE as it is handed
  over: `captureId`, `jobId`, `fileStart`/`fileEnd`, `part`, `partial`, `sizeBytes` and `checksum`
  are required; `index` and `path` are gone — a file is named by its grid slot and part, and the
  staging path is never on the wire. No producer existed before this change, so no consumer can
  have depended on the old shape.

### Changed

- `person.created` (EP-28.5): the description says what is sent — a name and whether there is an
  image; a person has no role of their own (roles are per asset, on its cast), so `roleInMedia` is
  not sent. The field stays optional; the payload is unchanged.
- `schedule.validated` (EP-31): the `availability` issue kind is now produced — the rendition an
  item airs is not online, intact and the channel's in HSM; the description says what `rights` and
  `availability` mean instead of what they waited for.
- `alert.raised` is emitted by the service watching the condition, not only Logging & Analytics:
  RIM raises `recording-missed` (critical) and `recording-partial` (warning) for a hole in a
  recording (EP-39). Description only; the payload is unchanged.

### Added

- `@atlas/contracts/workflow` (EP-22.2) — a subpath export, so FEEL's parser loads only where
  workflows are read: the workflow DSL's types (`WorkflowDefinition`, `Step`, the step configs),
  `validateDefinition` (the `workflow-definition` schema, the graph rules of the DSL doc §6, and
  every expression held to the **restricted FEEL subset** decided for EP-23.6 — `FEEL_SUBSET` names
  the refused construct), `feelProblem`, `referencedVars`, `FEEL_ROOTS`, `FEEL_FUNCTIONS`. Lifted
  from `reference/bms-workflow`; new dependency `feelin`.
- `asset.approved` (EP-28.7): optional `automatic` — MAM approved the asset itself, its category
  chain saying `reviewNeeded: false`; the approver is then `mam` and the envelope's actor a service.
- `RoleClass` (EP-28.5): a shared Tier-0 `$def` — `on-screen` | `crew` — exported with the other
  shared types; `vocabulary-term` carries it as `roleClass`, for `cast-role` terms only.
- `taxonomy.updated` (EP-28.3): `kind` takes the flat vocabularies MAM now manages — `genre`,
  `supply-type`, `production-group`, `cast-role` — beside the existing ones.
- `vocabulary-term` (EP-28.3): `version`, for the compare-and-set on update and merge; `createdBy`
  is a user id as text, not a ULID (IAM's ids are not all ULIDs).
- `taxonomy.updated` carries an optional `path` (#260): for a category, its materialized path after
  the change — a consumer that keys anything by category path learns a move without a fetch.
- `ingest.detected` carries `ingestJobId` (EP-21.1): the job the detection created. Without it a
  live view of the ingest queue could not tell which row a detection was — the MVP acceptance
  journey waited for its upload's detection on the socket and had nothing to match it by.
- `ingest.accepted` carries what MAM needs to create the asset and what MTS needs to choose its
  first renditions (EP-15.5): `ingestJobId`, `sourceKind`, `filename`, `sizeBytes`, `title`,
  `mediaType`, `fileType`, `createdBy`. Optional; RIM is its first producer. Its description now says
  when it is emitted: once the original is in HSM, in the transaction that marks the job registered.
- `file.placed` carries `fileId`, `variant` and `sizeBytes`, and `file.moved` carries `fileId` and
  `variant` (EP-14; ADR-0009) — the ledger row and what tells two files of one kind apart, so MAM's
  mirror lands a placement or a move on the right row. Optional; HSM is their first producer.
- `asset.updated` carries `expiresAt` (a date-time, or null when cleared) exactly when
  `changedFields` names it — the one lifecycle value a metadata edit changes, so Scheduling's record
  of approvals (EP-31) never has to read it back from MAM. Optional; nothing else changes.
- `schedule.validated` gains the `approval` issue kind (the media is not approved in the channel)
  and an optional `version` (the schedule version validated). The kinds are reordered by what each
  validator reads; no value was removed.
- `liveSubjectFor(channelId, type)` → `live.<channelId>.<type>`: the subject of a PROGRESS message,
  outside the durable stream's `atlas.>` so it is never stored, replayed or audited (messaging §1.1,
  EP-16.4). First user: `transcode.progress`.

## [0.2.0] — 2026-09-13

### Breaking

- `permissions.changed` — `permissionVersion` renamed to **`permVersion`**, the name FR-IAM-14, the
  JWT claim, the internal header and every consumer already used (EP-02.3). The event had no
  producer at the time; it has one since EP-10.6.
- `config.changed` and the other events whose enums were inlined now `$ref` the shared `$defs` in
  `common.schema.json` (EP-02.5). Same values — `SettingScope`, `Tier`, task kinds — one definition;
  a consumer that imported the inline enum type imports the shared one.

### Added

- **`audit.recorded`** event: `{ entityType, entityId, revision, action, origin: { service }, delta }`
  — every mutation's field-level before/after, in the write's own transaction (EP-19.2).
- **`delta(before, after)`** and the `Delta` type — the diff every producer of `audit.recorded`
  uses, moved here from MAM when Scheduling became the second producer (EP-18).
- **Generated payload types** (`EventPayloads['asset.created']`, `EventType`) projected from the
  same schema files the validators load; `npm run api:check` fails CI on drift (EP-02.3).
- **Tier-0 enums as values**: `TierValues`, `SettingScopeValues`, … with the type derived
  (EP-02.5). Every schema `enum` is inventoried in `tier0-enums.json`; `tier0:check` holds it.
- `gateway.access.logged` — `route` (the matched prefix, bounded) and `traceId` (a W3C trace id,
  `^[0-9a-f]{32}$`) (EP-08.6).
- `setting-descriptor` — the scope enum is the shared `SettingScope` (EP-06).

## [0.1.0] — 2026-07-31

### Added

- Lifted from `reference/contracts` into the workspace as its first package (EP-02.1).
- `buildEnvelope`, `follow`, `validateMessage`, `subjectFor` — the envelope built and validated
  against `envelope.schema.json`; `validatePayload` for every one of the 53 event payloads, keyed
  by type; `validateDomain` for the domain schemas; `ulid`/`isUlid`; `EVENT_TYPES`,
  `DOMAIN_SCHEMAS`, `isEventType` (EP-02.2).

[Unreleased]: https://github.com/atlasms/platform/compare/contracts-v0.2.0...HEAD
[0.2.0]: https://github.com/atlasms/platform/compare/contracts-v0.1.0...contracts-v0.2.0
[0.1.0]: https://github.com/atlasms/platform/commit/53d8e9b
