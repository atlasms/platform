// GENERATED FROM docs/architecture/schemas — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// schemas disagree. The same files are loaded at runtime by @atlas/contracts to VALIDATE a payload;
// this is the compile-time projection of them, not a second opinion.

// --- shared types (common.schema.json#/$defs) ---

/** ULID identifier (used for messageId/correlationId and most entity ids). */
export type Ulid = string;

/** Channel/tenant scope id; present on every row and message. */
export type ChannelId = string;

/** HSM storage tier. */
export const TierValues = ['online', 'near-line', 'offline'] as const;
export type Tier = (typeof TierValues)[number];

/** The kind of generated media version. */
export const RenditionKindValues = [
  'original',
  'proxy',
  'broadcast',
  'thumbnail',
  'vtt-filmstrip',
  'hover-preview',
] as const;
export type RenditionKind = (typeof RenditionKindValues)[number];

export interface Checksum {
  algorithm: string;
  value: string;
}

export interface Rendition {
  kind: RenditionKind;
  /** Disambiguates files of the same kind (data-model §1.5): a VTT filmstrip is two renditions of kind `vtt-filmstrip` — the sprite image (`sprite`) and the WebVTT cues (`cues`). Absent for a kind that has one file. */
  variant?: string;
  /** HSM-resolved logical path. */
  path: string;
  checksum: Checksum;
  /** The container, as a file extension (`mp4`, `mxf`, `m4a`, `jpg`, `vtt`) — what MTS wrote. HSM's path names no format, and an asset made from a rendition (a render, EP-26.6) takes its `fileType` from here. */
  fileType?: string;
  sizeBytes?: number;
  durationSec?: number;
  /** Frames per second of the video stream, as MTS measured it on the output (`30000/1001` is 29.97002997…, not rounded). The edit grid of an editing proxy (ADR-0011: `floor(mediaTime·fps)`). Absent on a still, on audio, and when it could not be read. */
  frameRate?: number;
}

/** ffprobe-derived technical metadata; additive fields allowed. */
export interface TechnicalMetadata {
  container?: string;
  /** The container as a file extension (`mxf`, `mp4`), as `Rendition.fileType`. HSM's own path names no format; a copy made for a playout is given this one (EP-31.8). */
  fileType?: string;
  videoCodec?: string;
  audioCodec?: string;
  durationSec?: number;
  width?: number;
  height?: number;
  aspectRatio?: string;
  audioChannels?: number;
  /** One entry per audio track, in the file's order: how many channels it carries. `[2]` is one stereo track, `[1, 1]` two mono tracks. A playlist names each track to the playout (EP-31.6). */
  audioTracks?: number[];
  frameRate?: number;
  /** False for an interlaced picture. Absent when the file does not say. */
  progressive?: boolean;
}

export interface Error {
  code: string;
  message: string;
  retryable?: boolean;
}

/** A generic pointer to any Atlas entity, used by cross-cutting events (tasks, notifications, alerts, publishing, audit). */
export interface EntityRef {
  /** The referenced entity's kind. */
  entityType: string;
  /** Id of the referenced entity (usually a ULID; may be an external id for feed items). */
  entityId: string;
}

/** Uniform severity for notifications, tasks and alerts. */
export const SeverityValues = ['info', 'warning', 'critical'] as const;
export type Severity = (typeof SeverityValues)[number];

/** Kind of human-in-the-loop task. One definition: BMS declares it in a workflow, emits it in workflow.task.created, and Notifications re-emits it in task.created — three sites had two value sets (workflow.task.created could not express 'generic'). */
export const TaskKindValues = ['approve', 'edit', 'review', 'generic'] as const;
export type TaskKind = (typeof TaskKindValues)[number];

/** Who a task is assigned to, or a message addressed to. A workflow's human step names a user or a ROLE (the workflow DSL's assignee), so a task can be assigned to everyone holding a role; a group or a role is resolved to its people when the inbox is READ, not when the task is made (decided 2026-10-16). */
export const PrincipalKindValues = ['user', 'group', 'role'] as const;
export type PrincipalKind = (typeof PrincipalKindValues)[number];

/** IAM account state; a state machine with coded transitions (lockout, invitation). */
export const UserStateValues = ['active', 'disabled', 'locked', 'invited'] as const;
export type UserState = (typeof UserStateValues)[number];

/** Levels a Tier-3 setting can be written at. Resolution is nearest-wins: code default -> deployment -> channel -> category -> user (design §2.5). */
export const SettingScopeValues = ['deployment', 'channel', 'category', 'user'] as const;
export type SettingScope = (typeof SettingScopeValues)[number];

/** A cast role's class (EP-28.5): in front of the camera or behind it. A property of the cast-role TERM, not of each assignment. */
export const RoleClassValues = ['on-screen', 'crew'] as const;
export type RoleClass = (typeof RoleClassValues)[number];

/** Who or what set an asset field (FR-MAM-8, EP-27.5): a person, a measurement of the media (the probe, a transcode), or AI enrichment. Ranked user > technical > ai: a lower-ranked value never replaces a higher one, it is held beside it (mam.md §13u). */
export const MetadataSourceValues = ['user', 'technical', 'ai'] as const;
export type MetadataSource = (typeof MetadataSourceValues)[number];

/** A media-editor clip's transition in from the clip before it (EP-26.5; media-editor.md §5.3). Absent is a cut. Tier 0: each value is an FFmpeg graph MTS implements — never raw FFmpeg. */
export const TransitionValues = ['dissolve', 'fade-black', 'wipe-left', 'wipe-right'] as const;
export type Transition = (typeof TransitionValues)[number];

/** A filter on one media-editor clip (EP-26.5; media-editor.md §5.3), applied in the order listed. `mute` is the only one an audio timeline takes. Tier 0: each value is an FFmpeg filter MTS implements — never raw FFmpeg. */
export const ClipFilterValues = [
  'grayscale',
  'sepia',
  'brighten',
  'darken',
  'contrast',
  'blur',
  'sharpen',
  'mute',
] as const;
export type ClipFilter = (typeof ClipFilterValues)[number];

/** Which AI tier ran: online (interactive, bounded latency) or offline (batch). Not the HSM storage Tier. */
export const AiTierValues = ['online', 'offline'] as const;
export type AiTier = (typeof AiTierValues)[number];

/** An enrichment task; each is its own model pipeline in the AI service. */
export const AiTaskValues = [
  'faces',
  'objects',
  'shots',
  'scenes',
  'stt',
  'language-id',
  'keywords',
  'summary',
] as const;
export type AiTask = (typeof AiTaskValues)[number];

/** A category web profile's default web state (EP-37.3): whether media here are sent to the site at all. */
export const WebStateValues = ['published', 'unpublished'] as const;
export type WebState = (typeof WebStateValues)[number];

/** When a category's media are sent to the site (EP-37.3/37.10): on approval, at an airing's scheduled start once its schedule is sent to air, or by hand. */
export const SendTriggerValues = ['on-approval', 'on-broadcast', 'manual'] as const;
export type SendTrigger = (typeof SendTriggerValues)[number];

/** An outbound publishing connector; each is its own integration. `feed` is an outbound feed's push (EP-37.6) of a custom document; an EPG feed's push is `epg`. */
export const PublishKindValues = ['epg', 'hbbtv', 'social', 'web', 'feed'] as const;
export type PublishKind = (typeof PublishKindValues)[number];

// --- one payload per events/<type>.payload.schema.json ---

/** Emitted by AI Enrichment when a job's tasks finish. Results are recorded as derived/suggestions in MAM (FR-AI-3). */
export interface AiEnrichmentCompletedPayload {
  assetId: Ulid;
  jobId?: Ulid;
  tier?: AiTier;
  results: { task: AiTask; output?: unknown; confidence?: number }[];
}

/** Emitted by AI Enrichment when an enrichment task fails. Off the critical path — consumed by Notifications and Logging; never blocks ingest or approval. */
export interface AiEnrichmentFailedPayload {
  assetId: Ulid;
  task: AiTask;
  error: Error;
  at: string;
}

/** Emitted by AI Enrichment with provisional suggestions for human confirmation (never auto-applied - FR-AI-3). Consumed by MAM, Notifications. */
export interface AiSuggestionRaisedPayload {
  assetId: Ulid;
  /** Which AI tier produced these. */
  tier?: AiTier;
  suggestions: {
    kind: 'person' | 'tag' | 'subject' | 'caption';
    value: string;
    confidence?: number;
  }[];
}

/** Emitted by the service watching a condition when it trips — Logging & Analytics for monitored thresholds (DLQ growth, checksum-mismatch rate, restore-ETA breach, storage target down), RIM for a hole in a recording (recording-missed, recording-partial; EP-39). Consumed by Notifications for delivery. */
export interface AlertRaisedPayload {
  alertId: Ulid;
  /** Service or subsystem that is the subject of the alert. */
  source: string;
  /** Alert rule id/name, e.g. "dlq-depth", "checksum-mismatch", "restore-eta-breach". */
  kind: string;
  severity: Severity;
  subjectRef?: EntityRef;
  message: string;
  /** Optional numeric context. */
  metric?: { name?: string; value?: number; threshold?: number };
  raisedAt: string;
}

/** Emitted by MAM when an asset is approved for air. Consumed by Scheduling, Integration, Logging. */
export interface AssetApprovedPayload {
  assetId: Ulid;
  /** User id who approved (manual verdict); `mam` when `automatic`. */
  approver: string;
  /** true when MAM approved the asset itself because its category chain says reviewNeeded: false (EP-28.7) — no person reviewed it. Absent on a manual verdict. */
  automatic?: boolean;
  approvedAt?: string;
  /** Who created the asset — told of a verdict on it (EP-25.5). */
  createdBy?: string;
  /** The asset's category path, resolved when the event was made — what a recipient's read access is checked against (EP-25.5). */
  categoryPath?: string;
  /** When the media becomes unusable and requires re-review. Absent = permanent approval. Defaults from the asset's category (FR-TAX-7), overridable per asset. */
  expiresAt?: string;
  /** EP-28.7: the asset's keepDuration as its category chain resolves it at approval (an ISO-8601 duration: how long the media stays ONLINE after use). Handed to HSM, whose tiering (EP-36) acts on it; absent when the chain sets none. */
  keepDuration?: string;
  /** EP-36.3: how many airings the asset's rights allow, when it says. HSM may send its files down a tier once they are used up (FR-HSM-6). */
  allowedBroadcastCount?: number;
  /** Optional id of the workflow review step that produced this verdict (FR-APP-5). */
  reviewPointId?: string;
}

/** Emitted by MAM when an asset record is created (usually from ingest.accepted). */
export interface AssetCreatedPayload {
  assetId: Ulid;
  /** The core fields required for every asset (FR-MAM-1). */
  core: {
    title: string;
    description?: string;
    durationSec?: number;
    fileType: string;
    resolution?: string;
    aspectRatio?: string;
    audioChannels?: number;
  };
}

/** Emitted by MAM when an asset is purged — chiefly a rejected asset whose retention window (retainUntil) has lapsed without replacement (FR-APP-8), or an explicit administrative deletion. Consumed by HSM (remove bytes per policy) and Logging. */
export interface AssetDeletedPayload {
  assetId: Ulid;
  /** Why the asset was purged. */
  reason: 'rejected-retention' | 'manual' | 'policy';
  /** User id for a manual deletion; absent when the scheduler purges automatically. */
  deletedBy?: string;
  deletedAt?: string;
}

/** Emitted by MAM when a previously-approved asset reaches its expiry (expiresAt) and becomes unusable, requiring manual re-review (FR-APP-7). Fired by MAM's internal scheduler, not a user action. Consumed by Scheduling (drop from schedulable set), Notifications, Logging. */
export interface AssetExpiredPayload {
  assetId: Ulid;
  /** The expiresAt that has now been reached. */
  expiredAt: string;
  /** User id whose approval just lapsed. */
  priorApprover?: string;
  /** Who created the asset — told of a verdict on it (EP-25.5). */
  createdBy?: string;
  /** The asset's category path, resolved when the event was made — what a recipient's read access is checked against (EP-25.5). */
  categoryPath?: string;
  /** Whether expiresAt came from a per-asset override or the inherited category default (FR-TAX-7). */
  expirySource?: 'asset' | 'category';
}

/** Emitted by MAM when renditions are attached and mandatory metadata is present. */
export interface AssetReadyPayload {
  assetId: Ulid;
}

/** Emitted by MAM when an asset is rejected in review. Consumed by Notifications, Logging. */
export interface AssetRejectedPayload {
  assetId: Ulid;
  reason: string;
  /** User id who rejected (manual verdict). */
  rejectedBy?: string;
  rejectedAt?: string;
  /** Who created the asset — told of a verdict on it (EP-25.5). */
  createdBy?: string;
  /** The asset's category path, resolved when the event was made — what a recipient's read access is checked against (EP-25.5). */
  categoryPath?: string;
  /** When the rejected media is purged if not replaced first (FR-APP-8). Absent = kept until manual/policy disposition. */
  retainUntil?: string;
  /** Optional id of the workflow review step that produced this verdict (FR-APP-5). */
  reviewPointId?: string;
}

/** Emitted by MAM when a new version supersedes a prior asset (metadata cloned, new id). Consumed by Scheduling, Logging. */
export interface AssetReplacedPayload {
  oldId: Ulid;
  newId: Ulid;
}

/** Emitted by MAM when an asset is approved at a workflow review point that does NOT approve it (EP-24.7, decided 2026-11-06): the verdict is recorded in the asset's verdict history and moves that point's workflow step, and the asset's state does not change. The point whose approval approves the asset emits asset.approved; a rejection at any point emits asset.rejected. Consumed by BMS. */
export interface AssetReviewedPayload {
  assetId: Ulid;
  /** User id who approved at this point. */
  reviewer: string;
  reviewedAt?: string;
  /** The workflow review step this approval was given at — the only step it moves. */
  reviewPointId: string;
  /** Who created the asset. */
  createdBy?: string;
  /** The asset's category path when the event was made. */
  categoryPath?: string;
}

/** Emitted by MAM when asset metadata changes. Consumed by WebSocket, Search, Logging, and Scheduling (which keeps each asset's approval expiry to validate a schedule against, EP-31). */
export interface AssetUpdatedPayload {
  assetId: Ulid;
  /** Names of the fields that changed. */
  changedFields: string[];
  /** Provenance of the change (FR-MAM-8): `user` for a person's write, `technical` for a value MAM measured from the media (EP-27.5). */
  source?: MetadataSource;
  /** Present exactly when `changedFields` names `allowedBroadcastCount`: the new value, or null when it was cleared. EP-36.3: how many airings the asset's rights allow; HSM keeps it to know when media is used up. */
  allowedBroadcastCount?: number | null;
  /** Present exactly when `changedFields` names `durationSec`: the new length, or null when it was cleared. EP-38.4: Newsroom keeps it to tell a clip that runs past its media's end. */
  durationSec?: number | null;
  /** Present exactly when `changedFields` names `expiresAt`: the new value, or null when the expiry was cleared. The one lifecycle value a metadata edit changes, carried so a consumer keeping approvals (Scheduling) never has to read it back from MAM. */
  expiresAt?: string | null;
}

/** Emitted by the OWNING service with every mutation, in the same transaction as the change — alongside the domain event when there is one, alone when there is not (an internal lifecycle step, a rendition attach). Carries the field-level before/after delta the change-history viewer reads (logging-analytics.md §6.4; FR-AUD-1..5); the owning service produces it at write time because only it holds the prior state. `actor` and `correlationId` are on the envelope, not here. Consumed by Logging. */
export interface AuditRecordedPayload {
  /** The owning service's noun for what changed: asset, field-schema, schedule, … The sink keys history on (entityType, entityId). */
  entityType: string;
  /** The entity's id in its owning service — a ULID for most entities, a name for keyed ones such as a field schema. */
  entityId: string;
  /** Monotonic per entity, +1 per mutation. Aligns with the entity's own version counter where it has one (an asset's `version`). */
  revision: number;
  /** The domain event this audits (asset.updated), or for a mutation that announces nothing, the operation itself (asset.attachRenditions). */
  action: string;
  origin: { service: string };
  /** Field name → { before, after }. A created entity has only `after`s; a removed field only a `before`. Values are the field's whole value — a JSON diff at field granularity, which is what the diff viewer renders. Fields that change on every write (updatedAt, version) are excluded: version IS `revision`. */
  delta: Record<string, { before?: unknown; after?: unknown }>;
}

/** Emitted by HSM when a stored copy's bytes are missing or not the ledger's: found by an integrity sweep (EP-36.5), or by a move, copy or restore reading its source. HSM raises the alert itself (alert.raised, checksum-mismatch). */
export interface ChecksumMismatchPayload {
  assetId: Ulid;
  rendition: RenditionKind;
  expected?: Checksum;
  /** Absent when the bytes are missing. */
  actual?: Checksum;
  /** The ledger row (HSM, ADR-0009). */
  fileId?: Ulid;
  variant?: string;
  /** The storage target the copy is on. */
  targetId?: string;
  tier?: Tier;
  /** True for another copy of the file; false for the one it is read from: the file is then quarantined. */
  replica?: boolean;
}

/** Emitted by HSM when an integrity sweep read a stored copy back and it matched the ledger (EP-36.5). One per copy checked. */
export interface ChecksumVerifiedPayload {
  assetId: Ulid;
  rendition: RenditionKind;
  checksum?: Checksum;
  verifiedAt?: string;
  /** The ledger row (HSM, ADR-0009). */
  fileId?: Ulid;
  variant?: string;
  /** The storage target the copy is on. */
  targetId?: string;
  tier?: Tier;
  /** True for another copy of the file; false for the one it is read from. */
  replica?: boolean;
}

/** Emitted by any service that owns admin-editable reference data (registries, vocabularies, settings) after a write. Consumers invalidate their cached reference snapshot and revalidate with If-None-Match. Design: docs/architecture/configuration-and-reference-data.md §5. */
export interface ConfigChangedPayload {
  /** Owning service/module, optionally dotted to the affected collection. */
  area: string;
  /** Which tier changed (Tier 1 / 2 / 3). Tier 0 enums never emit this — they change by release. */
  tier: 'registry' | 'vocabulary' | 'setting';
  /** Setting keys or entry ids affected. Omitted for a bulk change; consumers then refetch the whole area. */
  keys?: string[];
  /** Level the value was written at, for settings. */
  scopeLevel?: SettingScope;
  /** Id of the scope instance (channelId, categoryId, userId) when scopeLevel is not `deployment`. */
  scopeId?: string;
  /** Monotonic version of the emitting area's snapshot after the change. */
  configVersion: number;
  /** True when at least one changed descriptor declares `restart: true`; the owning service reports the change as pending. */
  restartRequired?: boolean;
  actorId?: Ulid;
}

/** Command issued by the Studio-hosted media editor (via the BFF) to flatten an edit timeline into a new rendition. Consumed by MTS, which renders it and emits transcode.completed. Design: docs/architecture/services/media-editor.md. */
export interface EditorRenderRequestedPayload {
  editProjectId: Ulid;
  /** Asset whose renditions the timeline references. */
  sourceAssetId: Ulid;
  /** The id of the asset the render BECOMES, minted by MAM when the render is requested (media-editor.md §5.1). MTS places the rendered file as this asset's `original` and announces transcode.completed/progress/failed under it; MAM creates the asset on completion. */
  outputAssetId: Ulid;
  /** Existing asset the rendered asset becomes the next version of (the version chain, mam.md §13t); absent = the rendered asset stands alone. */
  targetAssetId?: Ulid;
  /** The editor operates on video, audio, or image (basic-NLE, D3). */
  mediaKind: 'video' | 'audio' | 'photo';
  /** The edit decision list: an ordered set of clips (source in/out → timeline position) plus optional transitions and filters. Interpreted by the render worker; the authoritative shape is the EditProject timeline (media-editor.md §3). */
  timeline: {
    clips: {
      renditionRef: string;
      inSec: number;
      outSec: number;
      transitionIn?: Transition;
      transitionSec?: number;
      filters?: ClipFilter[];
    }[];
  };
  /** MTS profile id (Tier-1 registry) to encode the flattened result with. */
  outputProfile: string;
  /** User id who triggered the render. */
  requestedBy?: string;
}

/** Emitted by Integration/Feeds when a run finds an item its feed has not seen (EP-32.5; integration-feeds.md §13.4) — in the transaction that records the run's outcome and the item's key. Consumed by MAM, which creates the asset under `mappedAssetId`, by Newsroom, which keeps a wire item under `mappedWireId` (EP-38.5) — each may answer feed.item.rejected — and by Logging. */
export interface FeedItemReceivedPayload {
  feedId: Ulid;
  /** What the feed is called, for who cannot read feeds: a journalist sees where a wire came from (EP-38.5). */
  feedName?: string;
  /** The run that found the item (EP-32.5). */
  runId?: Ulid;
  /** The item's identity within its feed: the source's own id (the mapping's `key`), or `sha256:<hex>` of the mapped fields when the mapping has none. Integration announces each once per feed. */
  itemId: string;
  /** What the item becomes: "asset" (MAM) or "wire" (Newsroom). A consumer passes over what is not its own. */
  targetType: string;
  /** For targetType asset: the id Integration minted for the asset — MAM creates it under this id, so a redelivery cannot create two. */
  mappedAssetId?: Ulid;
  /** For targetType wire: the id Integration minted for the wire item. */
  mappedWireId?: Ulid;
  /** The mapped values by target (title, mediaType, … extended.<key>; integration-feeds.md §6.2): each a string, a number, a list of strings, or — for a lookup — { lookup, label }, a vocabulary label MAM resolves to a term (EP-32.5). For a wire: headline, body, itemId, publishedAt, embargoUntil, urgency, language. Open here because whoever the item is for checks every value: MAM by the same rules as POST /assets. */
  fields?: Record<string, unknown>;
  receivedAt: string;
}

/** Emitted by MAM when it cannot create the asset a feed.item.received describes (EP-32.5; integration-feeds.md §13.4) — a category that is not live, a label no term answers to, an extended field the category's schema does not have — and by Newsroom when it cannot keep the wire item (EP-38.5). Committed with the consumer's seen-mark: the item is acknowledged, not retried, and nothing is created. Consumed by Integration's delivery log (EP-32.6) and by Logging. */
export interface FeedItemRejectedPayload {
  feedId: Ulid;
  runId?: Ulid;
  itemId: string;
  /** The id the asset would have had; absent for a wire item. */
  mappedAssetId?: Ulid;
  /** Every reason, each naming its field. */
  problems: string[];
}

/** Emitted by HSM when a rendition moves between tiers. Consumed by MAM, Logging. */
export interface FileMovedPayload {
  assetId: Ulid;
  renditionKind?: RenditionKind;
  fromTier: Tier;
  toTier: Tier;
  /** The file's new path on its new target. */
  path?: string;
  /** The ledger row (HSM, ADR-0009). */
  fileId?: Ulid;
  variant?: string;
}

/** Emitted by HSM when a file's bytes are placed on a tier — new, or replacing the file of the same asset, kind and variant — in the transaction that records it in the ledger (ADR-0009). The checksum is HSM's own, of the bytes it wrote. Consumed by MAM (the FileRef mirror), Logging. */
export interface FilePlacedPayload {
  assetId: Ulid;
  renditionKind?: RenditionKind;
  tier: Tier;
  path: string;
  checksum?: Checksum;
  /** The ledger row (HSM, ADR-0009): stable across replacements of the same (asset, kind, variant). */
  fileId?: Ulid;
  /** Distinguishes files of one kind (a subtitle language, a thumbnail index). */
  variant?: string;
  /** Of the bytes HSM wrote and hashed. */
  sizeBytes?: number;
}

/** The API Gateway's access record: one per request at the edge, so every request appears exactly once. High-volume, so it ships via the log pipeline (structured log line -> Loki), NOT the broadcast bus, and is defined here so the audit sink and the gateway agree on one shape - the gateway's tests validate a real record against this schema. Inner-service access lines (#245) are a different, per-hop record and are not this event. Consumed by Logging & Analytics. */
export interface GatewayAccessLoggedPayload {
  requestId: Ulid;
  method: string;
  /** What the client asked for, verbatim. The edge is the one place the raw path is worth keeping. */
  path: string;
  /** The matched routing-table prefix, when the request matched one - bounded, so it aggregates. Absent on an unroutable request. */
  route?: string;
  status: number;
  /** Authenticated subject, when present. */
  userId?: string;
  ip?: string;
  latencyMs?: number;
  /** W3C trace id, when the request was traced. What links this line to its trace. */
  traceId?: string;
  at: string;
}

/** Emitted by IAM when a user is added to or removed from a group. Because effective permissions are the union of user and group rules, this bumps the user's permVersion and is consumed by the gateway/cache and the WebSocket service; also by Logging. */
export interface GroupMembershipChangedPayload {
  userId: Ulid;
  groupId: Ulid;
  action: 'added' | 'removed';
  /** The user's new permission version after this change. */
  permVersion?: number;
  by?: string;
  at: string;
}

/** Emitted by Notifications & Messaging, in the transaction of the change, once per PERSON whose inbox it changed (EP-25.7): a task assigned to them or one they take part in moved, a message reached them, a notification was raised for them. A PERSONAL message — the WebSocket service delivers it only to connections authenticated as `recipientUserId`, in its channel, whatever anyone's grants (websocket §5). It names WHAT changed and nothing of its content: the client re-reads its inbox through the API, which enforces who may read what. A recipient addressed through a group or a role is not named here (yet): such rows reach their readers by polling. */
export interface InboxChangedPayload {
  /** The one person this frame is for. */
  recipientUserId: string;
  /** Which list of the inbox changed. */
  kind: 'task' | 'message' | 'notification';
  /** The task, message or notification that changed. */
  id: string;
  at: string;
}

/** Emitted by RIM when an accepted file has been placed in HSM as its asset's original (EP-15.5) — in the transaction that marks the ingest job `registered`. The fan-out: MAM creates the asset under `assetId` (state created), MTS queues the first renditions from HSM's original, AI enrichment later. `assetId` is minted by RIM and held on the job before the bytes move, so a retry places the same bytes under the same asset. */
export interface IngestAcceptedPayload {
  assetId: Ulid;
  source?: string;
  /** HSM-placed original path. */
  path?: string;
  checksum: Checksum;
  technicalMetadata?: TechnicalMetadata;
  /** The RIM ingest job this asset came from. */
  ingestJobId?: Ulid;
  /** How it arrived: upload, watch, recorder, … (the job's sourceKind). */
  sourceKind?: string;
  /** As received. */
  filename?: string;
  sizeBytes?: number;
  /** What MAM names the new asset: the filename without its extension, until an editor changes it. */
  title?: string;
  /** video when the probe found a video stream, audio when only audio — MAM's mediaType. */
  mediaType?: string;
  /** The file's extension, lowercased — MAM's fileType. */
  fileType?: string;
  /** Who brought the file in (the ingest job's createdBy); the asset's createdBy. */
  createdBy?: string;
  /** EP-34.2 (decided 2026-12-06): the category the ingest named — the upload's, or its watch folder's or recorder's. MAM checked at intake that it is a live category of the channel taking media and that the person who named it may file assets there; MAM files the asset in it, and BMS selects the flow by it (EP-34.3). Absent: the asset is uncategorized. */
  categoryId?: string;
}

/** Emitted by RIM when new incoming content is detected, before acceptance. */
export interface IngestDetectedPayload {
  /** The ingest job this detection created — what a live view of the queue matches it to. */
  ingestJobId?: Ulid;
  /** Source id that detected the content. */
  source: string;
  sourceKind?: 'upload' | 'ftp' | 'watch' | 'recorder';
  /** Received/staging path. */
  path: string;
  sizeBytes?: number;
}

/** Emitted by RIM when incoming media fails an acceptance rule. */
export interface IngestRejectedPayload {
  ingestJobId?: Ulid;
  source?: string;
  /** How it arrived: upload, watch, recorder, … (the job's sourceKind), as ingest.accepted says it. */
  sourceKind?: string;
  /** Human-readable rejection reason. */
  reason: string;
  /** The acceptance rule that failed. */
  ruleId?: string;
  /** True if held for review rather than discarded. */
  quarantined?: boolean;
}

/** Emitted by Notifications & Messaging when a user sends a direct or group chat message. Consumed by the WebSocket service (live delivery) and Logging. */
export interface MessageSentPayload {
  /** The chat message id (distinct from the envelope messageId). */
  id: Ulid;
  /** Sender user id. */
  from: string;
  /** Recipients — users and/or groups. */
  to: { kind: PrincipalKind; id: string }[];
  /** Conversation thread, when part of one. */
  threadId?: Ulid;
  body: string;
  sentAt: string;
}

/** Emitted by Notifications & Messaging when a system notification is raised for a user (job done, approval needed, mention, alert). Consumed by the WebSocket service for live delivery. The `type` is a Tier-1 notification-type registry key (see configuration-and-reference-data.md §2.2). */
export interface NotificationRaisedPayload {
  id: Ulid;
  /** Recipient user id. */
  userId: string;
  /** Notification-type registry key, e.g. "asset.approval-needed", "transcode.failed". */
  type: string;
  subjectRef?: EntityRef;
  severity: Severity;
  title?: string;
  body?: string;
  createdAt: string;
}

/** Emitted by IAM when a user's effective permissions change; bumps permVersion so gateway/WebSocket re-check (FR-IAM-8). */
export interface PermissionsChangedPayload {
  userId: Ulid;
  permVersion: number;
}

/** Emitted by MAM when a person is added to the register (EP-28.5): a name and an optional image only (FR-PPL-2). A person has no role of their own — roles are per asset, on its cast entries — so `roleInMedia` is not sent. */
export interface PersonCreatedPayload {
  personId: Ulid;
  name: string;
  /** e.g. presenter, guest. */
  roleInMedia?: string;
  hasImage?: boolean;
}

/** Emitted by MAM when a person is associated with an asset in a role. */
export interface PersonLinkedPayload {
  personId: Ulid;
  assetId: Ulid;
  /** Role of this person for this asset. */
  roleForAsset?: string;
  /** User id, when a link originated from an AI suggestion. */
  confirmedBy?: string;
}

/** Emitted by HSM when hi-res files + playlist are delivered to the control-room destination. Consumed by Scheduling, Logging. */
export interface PlayoutExportCompletedPayload {
  scheduleId: Ulid;
  /** EP-31.7: the export, as Scheduling named it when it asked. */
  exportId?: Ulid;
  /** The destination's name on HSM's allow-list. */
  destination: string;
  /** Serialized playlist format. */
  format?: string;
  fileCount?: number;
  /** EP-31.7: the files' total size. */
  sizeBytes?: number;
  /** EP-31.7: how long it took, from the request to the playlist in place. */
  durationSeconds?: number;
}

/** Emitted by HSM when a schedule did not reach the control-room destination, which keeps the playlist it had before (EP-31.7). A critical alert.raised goes with it, unless a newer export took its place. Consumed by Scheduling, Logging. */
export interface PlayoutExportFailedPayload {
  scheduleId: Ulid;
  /** The export, as Scheduling named it when it asked. */
  exportId: Ulid;
  /** The destination's name on HSM's allow-list. */
  destination: string;
  /** Serialized playlist format. */
  format?: string;
  reason: string;
}

/** Emitted by Integration/Feeds when an outbound publish/connector delivery succeeds (EPG, HbbTV, social, web). Consumed by Logging. */
export interface PublishCompletedPayload {
  connectorId: Ulid;
  kind: PublishKind;
  subjectRef: EntityRef;
  destination: string;
  /** Provider-returned delivery receipt/id, when available. */
  receipt?: string;
  publishedAt: string;
}

/** Emitted by Integration/Feeds when an outbound publish/connector delivery fails. Consumed by Notifications (alert) and Logging. */
export interface PublishFailedPayload {
  connectorId: Ulid;
  kind: PublishKind;
  subjectRef: EntityRef;
  destination: string;
  error: Error;
  at: string;
}

/** Emitted by RIM when a recorder's file has been handed over and has become an ingest job (EP-39; ADR-0007), in the transaction that creates the job. One per file part: a capture continued after a crash is part 2, 3, … of the same file. */
export interface RecordingSegmentCompletedPayload {
  recorderId: Ulid;
  captureId: Ulid;
  /** The ingest job the file became. */
  jobId: Ulid;
  /** The start of the part of the recording this file IS — a grid slot, clipped to the window. The file itself starts up to the recorder's pad earlier. */
  fileStart: string;
  fileEnd: string;
  /** 1 for a file captured whole; 2, 3, … for a continuation after a crash. */
  part: number;
  /** The capture did not run to the end of its span — it was cut by a crash. The file is kept (ADR-0007 decision 3). */
  partial: boolean;
  /** When the capture started, by the worker's clock. */
  startedAt?: string;
  endedAt?: string;
  sizeBytes: number;
  checksum: Checksum;
  /** Start timecode HH:MM:SS:FF — since EP-39.3 the TIME OF DAY of the file's first frame (`startedAt`, the worker's clock) in the recorder's zone, at the file's probed frame rate, non-drop-frame at the nominal rate (29.97 counts 0–29). Absent when the file's frame rate could not be read. */
  tcIn?: string;
  /** End timecode HH:MM:SS:FF — the time of day of the last frame (`endedAt`), as tcIn. */
  tcOut?: string;
}

/** Emitted by HSM once per restore request, when every file it asked for is back online. Consumed by Scheduling, Notifications. */
export interface RestoreCompletedPayload {
  assetId: Ulid;
  renditionKind?: RenditionKind;
  restoreRequestId?: Ulid;
  /** EP-36.1: who asked for the restore: a user id, or a service's name when no person did. */
  requestedBy?: string;
  /** EP-36.1: files restored. */
  fileCount?: number;
  /** EP-36.1: their total size. */
  sizeBytes?: number;
  /** EP-36.1: the estimate given when the restore was accepted. */
  etaSeconds?: number;
  /** EP-36.1: how long it took, from the request to the last file online. */
  durationSeconds?: number;
}

/** Emitted by Scheduling when a bulletin that was handed over is in the schedule of its day (EP-38.6; scheduling.md §13h). Consumed by Newsroom, by the WebSocket service and by Logging; read under news:read. */
export interface RundownPlacedPayload {
  /** Also the id of the live item. */
  rundownId: Ulid;
  /** Of the hand-off this answers. */
  rundownVersion: number;
  scheduleId: Ulid;
  /** The schedule's version with the bulletin in it. A schedule.updated of a later one may say that it was moved or taken out. */
  scheduleVersion: number;
  start: string;
  end: string;
  at: string;
}

/** Emitted by Newsroom when a rundown is handed over, or handed over again (EP-38.6; newsroom.md §6.1). Consumed by Scheduling, which puts the bulletin into the schedule of its day as one live item under the rundown's id, with the clips as its sub-schedule, and answers with rundown.placed or rundown.refused. It carries all that Scheduling needs: nothing is asked of Newsroom. */
export interface RundownReadyPayload {
  rundownId: Ulid;
  /** The rundown's version as it was handed over. The answer names it, and a later hand-off has a higher one. */
  rundownVersion: number;
  title: string;
  /** The broadcast day. */
  date: string;
  /** The slot's start. */
  start: string;
  /** The slot's length. */
  durationSec: number;
  /** In running order. They do not overlap and none ends after the slot. */
  clips: {
    storyId: Ulid;
    paragraphId: Ulid;
    title: string;
    assetId: Ulid;
    inSec: number;
    outSec: number;
    offsetSec: number;
  }[];
  /** Who handed it over. */
  by: string;
  readyAt: string;
}

/** Emitted by Scheduling when a bulletin that was handed over cannot go into the schedule (EP-38.6; scheduling.md §13h). What an earlier hand-off placed is still there. Consumed by Newsroom, by the WebSocket service and by Logging; read under news:read. */
export interface RundownRefusedPayload {
  rundownId: Ulid;
  /** Of the hand-off this answers. */
  rundownVersion: number;
  /** There is no schedule for the day; it is being sent to the control room; or it was sent. */
  reason: 'no-schedule' | 'being-sent' | 'sent';
  /** The broadcast day whose schedule it is: the rundown's, or the one the bulletin would have to leave. */
  date: string;
  at: string;
}

/** Emitted by Newsroom when a rundown is made, changed (title, slot, length, story order, state) or deleted. Consumed by the WebSocket service and Logging; read under news:read. */
export interface RundownUpdatedPayload {
  rundownId: Ulid;
  /** The rundown's broadcast date/slot. */
  date?: string;
  state?: 'draft' | 'ready' | 'onair' | 'done';
  /** The rundown's version after the change. */
  version?: number;
  /** True when the rundown is gone; absent otherwise. */
  deleted?: boolean;
  /** Names of changed fields. */
  changed?: string[];
  by?: string;
  at: string;
}

/** Emitted by Scheduling when a schedule is sent to a control room: its playlist is written and HSM is asked to deliver it with its files, over a signed request (EP-31.7). Whether it arrived is playout.export.completed or playout.export.failed. Consumed by Integration, Logging. */
export interface ScheduleSentToAirPayload {
  scheduleId: Ulid;
  /** EP-31.7: this sending, named again by the playout.export.* that ends it. */
  exportId?: Ulid;
  /** EP-31.7: the version of the schedule that was sent. */
  version?: number;
  /** The destination's name on HSM's allow-list. */
  destination?: string;
  format?: string;
  /** Rule ensuring src_path resolves on the playout host (FR-SCH-5a). */
  pathRewriteRuleId?: string;
}

/** Emitted by Scheduling when a program table changes. Consumed by Integration (EPG), WebSocket. */
export interface ScheduleUpdatedPayload {
  scheduleId: Ulid;
  state?: 'draft' | 'validated' | 'sending' | 'sent' | 'failed';
  itemCount?: number;
  /** EP-39.4: the schedule's version after this change — a consumer keeping its live items (RIM) applies a change only over an older one. */
  version?: number;
  /** EP-39.4: the schedule's top-level LIVE items as they are after this change — every one, so the list replaces what was known. RIM records them; a recorder that follows the schedule captures each, padded. */
  liveItems?: { itemId: string; start: string; end: string }[];
  /** EP-37.8: the channel-local broadcast day this schedule is. */
  broadcastDate?: string;
  /** EP-37.8: the IANA zone the broadcast day is reckoned in. */
  timezone?: string;
  /** EP-37.8 (decided 2026-12-08: events carry the EPG's data): the schedule's PROGRAMMES as they are after this change — every top-level media and live item, in reel order; titles, fillers, breaks and a live item's sub-schedule are not programmes. Every one, so the list replaces what was known. Integration keeps them for the EPG and the schedule feeds. */
  items?: {
    itemId: string;
    start: string;
    end: string;
    live?: boolean;
    mediaId?: string;
    mediaTitle?: string;
    categoryId?: string;
    episode?: number;
    featured?: boolean;
    webTitle?: string;
    webSummary?: string;
    webDescription?: string;
  }[];
  /** EP-36.3: EVERY item of the schedule that airs a media, at any level, as they are after this change: programmes, fillers, breaks and a live item's sub-schedule. The list replaces what was known. HSM reads use from it (which media has aired, and what airs next); `items` leaves these out because they are not programmes. */
  media?: { mediaId: string; start: string; end: string; renditionKind?: string }[];
}

/** Emitted by Scheduling after an on-demand validation run (editor request or send-to-air pre-flight; FR-SCH-2). Consumed by the WebSocket service (surface results in the editor) and Logging. Validation is advisory and never a per-write gate. */
export interface ScheduleValidatedPayload {
  scheduleId: Ulid;
  valid: boolean;
  issues?: {
    kind:
      | 'gap'
      | 'overlap'
      | 'anchor'
      | 'approval'
      | 'expiry'
      | 'rights'
      | 'availability'
      | 'superseded';
    itemId?: Ulid;
    severity?: Severity;
    message?: string;
    seconds?: number;
  }[];
  validatedAt: string;
  /** The schedule version that was validated; a later edit makes the result stale. */
  version?: number;
}

/** Who has a story's script open, and where in it (newsroom.md §6.2). On live.<channel>.story.presence when that changes: best effort, never stored, and a courtesy rather than a lock. Read under news:read, as the story is. */
export interface StoryPresencePayload {
  storyId: Ulid;
  /** Everyone in it after the change. */
  present: { userId: string; sessionId: string; paragraphId?: Ulid; at: string }[];
}

/** Emitted by Newsroom when a story is made, changed (its fields, its rundown, status, assignment, script) or deleted. Consumed by the WebSocket service (an open story or rundown reads again) and Logging; read under news:read. */
export interface StoryUpdatedPayload {
  storyId: Ulid;
  /** The rundown this story is in after the change, if any. */
  rundownId?: Ulid;
  /** The wire item it was made from, if it was from one. That item is used from the story's version 1, and free again when the story is deleted. */
  wireId?: Ulid;
  /** What the newsroom calls it: what a notification names it by. */
  slug?: string;
  status: 'assigned' | 'writing' | 'review' | 'ready' | 'onair';
  /** Who has it after the change, if anyone. With `assignee` in `changed` it was just given to them. */
  assignee?: string;
  /** Why it was sent back to Writing; only on the change that did. */
  reason?: string;
  /** The story's version after the change. */
  version?: number;
  /** True when the story is gone; absent otherwise. */
  deleted?: boolean;
  /** Names of changed fields; `script` when a paragraph was saved, moved or removed, which leaves the story's own version as it was. */
  changed?: string[];
  /** The script's version after the change; only when `script` changed. */
  scriptVersion?: number;
  /** The paragraphs added, changed or removed, never their text. Absent when only the order changed. */
  paragraphIds?: Ulid[];
  by?: string;
  at: string;
}

/** Emitted by Notifications & Messaging when a task is created (assigned to a user or group). Consumed by the WebSocket service and Logging. A workflow human-task (workflow.task.created from BMS) is materialized as one of these. */
export interface TaskCreatedPayload {
  id: Ulid;
  /** User id or group id. */
  assignee: string;
  assigneeKind: PrincipalKind;
  kind: TaskKind;
  /** What the task is about (asset, workflow instance, story...). */
  subjectRef?: EntityRef;
  dueAt?: string;
  createdBy?: string;
  /** Set when the task originates from a BMS human step. */
  workflowInstanceId?: Ulid;
  createdAt: string;
}

/** Emitted by Notifications & Messaging when a task changes state (completed, forwarded/reassigned, cancelled). Consumed by the WebSocket service, BMS (to advance a waiting human step), and Logging. */
export interface TaskUpdatedPayload {
  id: Ulid;
  state: 'open' | 'forwarded' | 'done' | 'cancelled';
  /** User id who effected the change. */
  by?: string;
  /** New assignee when state is forwarded. */
  forwardedTo?: string;
  /** For a completed decision task: the verdict, e.g. "approved"/"rejected". */
  outcome?: string;
  at: string;
}

/** Emitted by MAM when an operator-managed vocabulary entry changes. Consumed by Search, WebSocket. The `kind` enum is Tier 0 (the SET of vocabularies is code-known); the terms themselves are data — see docs/architecture/configuration-and-reference-data.md. */
export interface TaxonomyUpdatedPayload {
  kind:
    | 'tag'
    | 'category'
    | 'subject'
    | 'classification'
    | 'structure'
    | 'genre'
    | 'supply-type'
    | 'production-group'
    | 'cast-role';
  action: 'created' | 'updated' | 'deleted' | 'moved' | 'deprecated' | 'merged';
  id: string;
  label?: string;
  /** For hierarchical categories. */
  parentId?: string;
  /** For a category: its materialized path after this change (/sports/football/). A move changes it for the node and every descendant; this is the moved node's. */
  path?: string;
  /** For action `merged`: the surviving term old references redirect to. */
  replacedById?: string;
  /** Snapshot version after this change; consumers may revalidate their cached reference snapshot. */
  configVersion?: number;
  /** EP-34.3: a category's own version after this change — a consumer keeping categories' paths (BMS) applies a change only over an older one, so a redelivery never moves a path back. */
  version?: number;
  /** EP-37.8: for a category, the EPG fields it SETS itself (MAM's EP-37.2 policies) — absent ones it inherits, which a consumer resolves nearest-wins over the paths it holds. On every category change; empty when the node sets none. */
  epg?: { showInEpg?: boolean; epgTitle?: string; epgDescription?: string };
  /** EP-37.10: for a category, the web publishing profile fields it SETS itself (MAM's EP-37.3 policies and webTarget) — absent ones it inherits, which a consumer resolves nearest-wins over the paths it holds. On every category change; empty when the node sets none. */
  web?: {
    webState?: WebState;
    sendTrigger?: SendTrigger;
    webTarget?: string;
    webKeepDuration?: string;
    publishStart?: string;
    publishEnd?: string;
    webCategory?: string;
    webTitle?: string;
    webSummary?: string;
    webDescription?: string;
    featured?: boolean;
  };
}

/** Emitted by MTS when all renditions for a job are produced and checksummed. Consumed by MAM and HSM. */
export interface TranscodeCompletedPayload {
  assetId: Ulid;
  jobId?: Ulid;
  /** the render (EP-26.6) whose output this is: present only on the completion of an `editor.render.requested`, where `assetId` is the rendered asset (the command's `outputAssetId`) and the one rendition is its `original`. MAM creates that asset from it (media-editor.md §5.1). */
  editProjectId?: Ulid;
  renditions: Rendition[];
}

/** Emitted by MTS after a job exhausts retries. Consumed by Notifications and BMS. */
export interface TranscodeFailedPayload {
  assetId: Ulid;
  jobId?: Ulid;
  /** the render (EP-26.6) that failed: present only when the failed job or refused command was an `editor.render.requested`, where `assetId` is the command's `outputAssetId`. MAM moves the project to `failed` (media-editor.md §5.1). */
  editProjectId?: Ulid;
  attempts?: number;
  /** Who asked for the transcode — the job's creator: a user, or a service (bms, rim). Notifications tells a user that it failed (EP-25.5); a service is told nothing. */
  requestedBy?: string;
  error: Error;
}

/** Command issued by BMS/RIM to MTS to enqueue a transcode job. Answered by transcode.completed or transcode.failed under the command's own correlationId — a well-formed command MTS cannot honour (an unknown preset, an input it cannot read) is answered transcode.failed at once (EP-22.4), so the issuer never waits on a job that was never queued. */
export interface TranscodeJobCreatePayload {
  assetId: Ulid;
  /** Transcode profile ids to produce. */
  presetIds: string[];
  /** A file under MTS's work root. Exactly one of inputPath and inputFile. */
  inputPath?: string;
  /** The asset's file in HSM, fetched by MTS at run time (EP-14.7) — how BMS names an input (EP-22.4). Exactly one of inputPath and inputFile. */
  inputFile?: { kind: string; variant?: string };
  /** Optional preset-id -> desired output path. */
  outputPaths?: Record<string, string>;
  /** Higher runs sooner. */
  priority?: number;
}

/** Best-effort progress from MTS; drives progress bars, not state. May be dropped under load. */
export interface TranscodeProgressPayload {
  jobId: Ulid;
  assetId?: Ulid;
  percent: number;
  /** Realtime factor, e.g. 2.0 = 2x realtime. */
  speed?: number;
}

/** Emitted by MTS when a worker begins a job. */
export interface TranscodeStartedPayload {
  jobId: Ulid;
  assetId: Ulid;
  workerId?: string;
}

/** Emitted by IAM when a user account is created. Consumed by Notifications (welcome/onboarding) and Logging. Carries no credentials or sensitive PII. */
export interface UserCreatedPayload {
  userId: Ulid;
  username: string;
  /** Display name. */
  name?: string;
  state: UserState;
  createdBy?: string;
  createdAt: string;
}

/** Emitted by IAM when a user account changes (profile, state, role/rule assignment). Consumed by the WebSocket service and Logging. Carries only the names of changed fields — actual before/after values ride the audit delta (Logging §6.4), keeping PII off the broadcast bus. */
export interface UserUpdatedPayload {
  userId: Ulid;
  /** Field names that changed, e.g. ["state", "assignments"]. */
  changed: string[];
  /** New state, when state changed. */
  state?: UserState;
  at: string;
}

/** Emitted by Newsroom when it has kept a wire item (EP-38.5; newsroom.md §6.3). Consumed by Integration's delivery log, whose item it settles by `wireId`, by the WebSocket service (an open list of wires reads again) and by Logging; read under news:read. It carries the headline and never the text. */
export interface WireReceivedPayload {
  /** Minted by Integration, which announced the item under it. */
  wireId: Ulid;
  /** The inbound feed it came by. */
  source: Ulid;
  /** What that feed was called when the item came. */
  sourceName?: string;
  /** The agency's own id. A later item of the same feed and id is a version of it. */
  itemId?: string;
  headline: string;
  /** IPTC's scale: 1 is the most urgent. */
  urgency?: number;
  embargoUntil?: string;
  /** When Integration received it. */
  at: string;
}

/** Emitted by BMS when the channel's CATALOG of workflows changes — a version published, a workflow activated, deactivated or archived (EP-22.11). The catalog (`GET /workflows/catalog`) is every ACTIVE workflow with its published definition, which every authenticated user's client keeps a copy of; this event is broadcast to all of them so each refetches what changed (an ETag'd catalog read, or the one version) and drops what left. Saving a draft does not emit it: drafts are not in anyone's copy. */
export interface WorkflowChangedPayload {
  workflowId: Ulid;
  /** What happened. A client branches on it: published/activated → (re)fetch; deactivated/archived → drop from the copy. */
  change: 'published' | 'activated' | 'deactivated' | 'archived';
  /** The workflow's state after the change. Only `active` is in the catalog. */
  state: 'draft' | 'active' | 'inactive' | 'archived';
  /** The newest published version — the one the catalog carries. */
  latestVersion: number;
  /** The workflow's revision after the change; a client holding an older one is stale. */
  revision: number;
  name?: string;
}

/** Emitted by BMS when a workflow instance reaches a terminal state. Consumed by Notifications and Logging. */
export interface WorkflowCompletedPayload {
  instanceId: Ulid;
  definitionId: Ulid;
  /** The asset the flow was about, when asset-scoped. */
  assetId?: Ulid;
  outcome: 'completed' | 'failed' | 'cancelled' | 'compensated';
  startedAt?: string;
  completedAt?: string;
  /** Present when outcome is failed. */
  error?: Error;
}

/** Emitted by BMS when a workflow instance reaches a step that another service must perform. Consumed by the target service and Logging. Concrete command steps are realized by issuing the target service's own command (e.g. a transcode step issues transcode.job.create); this event is the observable record that BMS requested the step. */
export interface WorkflowStepRequestedPayload {
  instanceId: Ulid;
  /** The published workflow definition this instance runs. */
  definitionId: Ulid;
  /** Node id within the workflow definition (NCName). */
  stepId: string;
  /** Matches the workflow-definition node kind driving this step. */
  stepKind: 'command' | 'human-task' | 'wait-event' | 'timer' | 'sub-flow';
  /** The service expected to act (e.g. "mts", "hsm"). Absent for internal steps. */
  target?: string;
  /** The asset in flow, when the step is asset-scoped. */
  assetId?: Ulid;
  /** Step-specific parameters; the target validates them against its own command contract. */
  params?: Record<string, unknown>;
}

/** Emitted by BMS when a human-in-the-loop task is created. Consumed by Notifications. */
export interface WorkflowTaskCreatedPayload {
  taskId: Ulid;
  workflowInstanceId?: Ulid;
  /** A user id, or the id of the group or role the task is offered to — `assigneeKind` says which. */
  assignee: string;
  /** What `assignee` names. A workflow's human step names a user or a role (EP-25.1). Absent means a user — what BMS sent before it said. */
  assigneeKind?: PrincipalKind;
  assetId?: Ulid;
  kind?: TaskKind;
  dueAt?: string;
  /** Set on a review step's task (EP-22.6): the point in the workflow this approval is for. The verdict is given in MAM, naming this point (`POST /assets/{id}/approve` or `/reject` with `reviewPointId`), and it — not completing the task — moves the workflow; Notifications refuses to complete such a task by hand, and closes it on BMS's `workflow.task.resolved`. */
  reviewPointId?: string;
  /** Set on a review step's task (EP-24.7): true when this point's approval approves the asset; false when it only passes the asset on — the approval is then given with `final: false` and recorded as `asset.reviewed`, the asset's state unchanged. A rejection rejects the asset at any point. */
  approving?: boolean;
}

/** EP-34.6 (decided 2026-12-06): emitted by BMS when a human step's `escalation.after` passes with its task still open — once per task. Consumed by Notifications, which NOTIFIES the escalation's target (`task.escalated`): `to` when the step names one, else the task's own assignee. Both actions notify for now; `reassign` moving the task is deferred, and `action` says which the author asked for. */
export interface WorkflowTaskEscalatedPayload {
  taskId: Ulid;
  workflowInstanceId: Ulid;
  stepId: string;
  /** What the step's escalation asked for — `notify` or `reassign` (the DSL's `HumanTaskConfig.escalation.action`). Both notify today. */
  action: string;
  /** Who to tell, as the step named them; absent: the task's assignee. */
  to?: { kind: PrincipalKind; id: string };
  assetId?: Ulid;
  at: string;
}

/** Emitted by BMS when something other than its completion in Notifications ends a workflow's task: a review step's verdict in MAM (EP-22.6) closes it DONE with the verdict as its outcome; the step timing out, or its workflow failing while the task is open, closes it CANCELLED (EP-22.9). Consumed by Notifications, which closes the task. */
export interface WorkflowTaskResolvedPayload {
  taskId: Ulid;
  workflowInstanceId: Ulid;
  /** How the task ends. Absent means done — what BMS sent before EP-22.9. */
  state?: 'done' | 'cancelled';
  /** For a done task: the verdict, "approved" or "rejected". Absent on a cancellation. */
  outcome?: string;
  /** For a cancellation: why — `timeout` (the step's timeout fired) or `workflow-ended` (its workflow failed while the task was open). */
  reason?: string;
  /** Who gave the verdict — a user id, or `mam` for an automatic approval. */
  by?: string;
  assetId?: Ulid;
  /** The point the verdict named; absent when it named none (it then resolves every review step waiting on the asset). */
  reviewPointId?: string;
  at: string;
}

/** Event type -> payload. `EventPayloads['asset.created']` is the payload of that event. */
export interface EventPayloads {
  'ai.enrichment.completed': AiEnrichmentCompletedPayload;
  'ai.enrichment.failed': AiEnrichmentFailedPayload;
  'ai.suggestion.raised': AiSuggestionRaisedPayload;
  'alert.raised': AlertRaisedPayload;
  'asset.approved': AssetApprovedPayload;
  'asset.created': AssetCreatedPayload;
  'asset.deleted': AssetDeletedPayload;
  'asset.expired': AssetExpiredPayload;
  'asset.ready': AssetReadyPayload;
  'asset.rejected': AssetRejectedPayload;
  'asset.replaced': AssetReplacedPayload;
  'asset.reviewed': AssetReviewedPayload;
  'asset.updated': AssetUpdatedPayload;
  'audit.recorded': AuditRecordedPayload;
  'checksum.mismatch': ChecksumMismatchPayload;
  'checksum.verified': ChecksumVerifiedPayload;
  'config.changed': ConfigChangedPayload;
  'editor.render.requested': EditorRenderRequestedPayload;
  'feed.item.received': FeedItemReceivedPayload;
  'feed.item.rejected': FeedItemRejectedPayload;
  'file.moved': FileMovedPayload;
  'file.placed': FilePlacedPayload;
  'gateway.access.logged': GatewayAccessLoggedPayload;
  'group.membership.changed': GroupMembershipChangedPayload;
  'inbox.changed': InboxChangedPayload;
  'ingest.accepted': IngestAcceptedPayload;
  'ingest.detected': IngestDetectedPayload;
  'ingest.rejected': IngestRejectedPayload;
  'message.sent': MessageSentPayload;
  'notification.raised': NotificationRaisedPayload;
  'permissions.changed': PermissionsChangedPayload;
  'person.created': PersonCreatedPayload;
  'person.linked': PersonLinkedPayload;
  'playout.export.completed': PlayoutExportCompletedPayload;
  'playout.export.failed': PlayoutExportFailedPayload;
  'publish.completed': PublishCompletedPayload;
  'publish.failed': PublishFailedPayload;
  'recording.segment.completed': RecordingSegmentCompletedPayload;
  'restore.completed': RestoreCompletedPayload;
  'rundown.placed': RundownPlacedPayload;
  'rundown.ready': RundownReadyPayload;
  'rundown.refused': RundownRefusedPayload;
  'rundown.updated': RundownUpdatedPayload;
  'schedule.sent-to-air': ScheduleSentToAirPayload;
  'schedule.updated': ScheduleUpdatedPayload;
  'schedule.validated': ScheduleValidatedPayload;
  'story.presence': StoryPresencePayload;
  'story.updated': StoryUpdatedPayload;
  'task.created': TaskCreatedPayload;
  'task.updated': TaskUpdatedPayload;
  'taxonomy.updated': TaxonomyUpdatedPayload;
  'transcode.completed': TranscodeCompletedPayload;
  'transcode.failed': TranscodeFailedPayload;
  'transcode.job.create': TranscodeJobCreatePayload;
  'transcode.progress': TranscodeProgressPayload;
  'transcode.started': TranscodeStartedPayload;
  'user.created': UserCreatedPayload;
  'user.updated': UserUpdatedPayload;
  'wire.received': WireReceivedPayload;
  'workflow.changed': WorkflowChangedPayload;
  'workflow.completed': WorkflowCompletedPayload;
  'workflow.step.requested': WorkflowStepRequestedPayload;
  'workflow.task.created': WorkflowTaskCreatedPayload;
  'workflow.task.escalated': WorkflowTaskEscalatedPayload;
  'workflow.task.resolved': WorkflowTaskResolvedPayload;
}

export type EventType = keyof EventPayloads;
