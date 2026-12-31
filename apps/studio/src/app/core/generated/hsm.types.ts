// GENERATED FROM docs/architecture/openapi/hsm.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: HSM's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

export type Ulid = string;

/** The destination's root as the playout host sees it, as the export profile holds it. */
export interface PathRewrite {
  playoutRoot: string;
  pathStyle: 'windows' | 'posix';
}

export interface PlayoutExport {
  id: Ulid;
  channelId: string;
  scheduleId: Ulid;
  destination: string;
  format: string;
  /** The playlist's place under the destination's root. */
  playlistKey: string;
  files: {
    fileId: Ulid;
    assetId: Ulid;
    kind: FileKind;
    sha256: string;
    sizeBytes: number;
    modifiedAt: string;
    key: string;
    operationId: Ulid;
  }[];
  state: 'copying' | 'publishing' | 'completed' | 'failed';
  publishOperationId?: Ulid;
  error?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface PlayoutFile {
  assetId: Ulid;
  kind: FileKind;
  variant?: string;
  found: boolean;
  fileId?: Ulid;
  tier?: Tier;
  status?: 'available' | 'restoring' | 'missing' | 'quarantined';
  /** Where the copy will be, from the playout host's side. Absent when the file's type was never recorded. */
  path?: string;
  /** The copy's modification time. */
  modifiedAt?: string;
  sha256?: string;
  sizeBytes?: number;
  /** common.schema.json TechnicalMetadata. */
  technical?: Record<string, unknown>;
}

/** Tier 0 — common.schema.json RenditionKind. */
export type FileKind =
  'original' | 'proxy' | 'broadcast' | 'thumbnail' | 'vtt-filmstrip' | 'hover-preview';

/** Tier 0 — common.schema.json Tier. */
export type Tier = 'online' | 'near-line' | 'offline';

/** The File record (file.schema.json) as HSM keeps it — the system of record for where the bytes are and whether they are intact. One live file per (asset, kind, variant); `version` is the audit revision and the compare-and-set token. */
export interface File {
  id: Ulid;
  channelId: string;
  assetId: Ulid;
  kind: FileKind;
  variant?: string;
  storage: {
    targetId: string;
    path: string;
    since?: string;
    tier: Tier;
    status: 'available' | 'restoring' | 'missing' | 'quarantined';
  };
  checksum: { algorithm: 'sha256'; value: string };
  sizeBytes: number;
  /** When an integrity sweep last read the bytes back where they are now, and they matched (EP-36.5). Absent: not yet. */
  lastVerifiedAt?: string;
  technical?: Record<string, unknown>;
  provenance?: {
    producedBy?: 'ingest' | 'transcode' | 'editor' | 'import';
    jobId?: Ulid;
    profile?: string;
  };
  version: number;
  createdAt: string;
  updatedAt: string;
  deletedAt?: string;
  /** Verified copies on other targets. */
  replicas: {
    targetId: string;
    path: string;
    tier: Tier;
    sizeBytes: number;
    createdAt: string;
    lastVerifiedAt?: string;
  }[];
}

/** A file operation, leased by a worker. A retry is an idempotent restart; a refusal dead-letters at once. */
export interface Operation {
  id: Ulid;
  channelId: string;
  /** Tier 0. release: HSM removing bytes nothing references, queued in the transaction that made them unreferenced. restore: a file brought back online, its lower copy kept (EP-36.1). repair: a quarantined file's bytes written again from a good replica (EP-36.5). */
  kind: 'copy' | 'move' | 'delete' | 'release' | 'restore' | 'repair';
  fileId?: Ulid;
  assetId?: Ulid;
  /** restore: the target its bytes are read from. */
  fromTargetId?: string;
  toTargetId?: string;
  /** Tier 0: the lease's state machine. waiting: asked an archive to thaw the bytes, and checks again at retryAt; no attempt is spent (EP-36.2). */
  state: 'queued' | 'running' | 'waiting' | 'completed' | 'failed' | 'dead-letter';
  /** When the archive was first asked to make the bytes readable. */
  thawRequestedAt?: string;
  attempts: number;
  retryAt?: string;
  bytesDone: number;
  bytesTotal?: number;
  progress: number;
  error?: string;
  requestedBy: string;
  policyId?: Ulid;
  /** Why HSM queued it itself, for example the policy rule that was met (EP-36.3). */
  reason?: string;
  /** completed without moving anything: why. */
  note?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface TierPolicyInput {
  name: string;
  toTier: 'near-line' | 'offline';
  /** Which files it moves. By default proxies and thumbnails stay online, so the asset can still be browsed. */
  kinds?: FileKind[];
  /** At least one. A file goes down when any of them is met. */
  rules: { unusedDays?: number; keepDurationOver?: boolean; usedUp?: boolean };
  /** How near to air media must be online, in hours. It is not sent down inside that time, and HSM restores it ahead of it (EP-36.4). The largest of the channel's enabled policies counts for the whole channel; with none, 48. */
  aheadHours?: number;
  /** A file stays at least this long where it arrived, so one that was just restored is not sent straight back. */
  minDays?: number;
  enabled?: boolean;
}

export type TierPolicy = TierPolicyInput & {
  id: Ulid;
  channelId: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

/** Tier 0 (EP-36.1). failed: at least one file could not be brought back; it stays where it was. */
export type RestoreState = 'restoring' | 'completed' | 'failed';

export interface RestoreAccepted {
  restoreRequestId?: Ulid;
  /** Seconds from now until every file should be online; 0 when they are. */
  etaSeconds: number;
  etaAt?: string;
  files: RestoreFile[];
}

export interface RestoreFile {
  fileId: Ulid;
  kind: FileKind;
  variant?: string;
  operationId: Ulid;
  fromTargetId?: string;
  fromTier: Tier;
  sizeBytes: number;
}

/** One request to bring an asset's files online. The ETA is worked out when it is accepted, from each source target's read speed and delay and the restores already ahead of it there; `overdueAt` is set, and an alert raised, when it passes unfinished. HSM asks by itself for media that airs soon (EP-36.4): `requestedBy` is then `hsm`, and `airsAt` the airing it is for. */
export interface RestoreRequest {
  id: Ulid;
  channelId: string;
  assetId: Ulid;
  state: RestoreState;
  files: RestoreFile[];
  etaSeconds: number;
  etaAt: string;
  overdueAt?: string;
  error?: string;
  /** A user id, or a service's name when no person asked. */
  requestedBy: string;
  /** Set when HSM asked by itself: the start of the airing it is for. */
  airsAt?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

export interface StorageTargetInput {
  name: string;
  tier: Tier;
  /** Tier 0 — a driver per kind (ADR-0009). */
  kind: 'fs' | 's3';
  /** fs: an absolute path under the storage mounted into HSM. */
  root?: string;
  s3?: {
    endpoint?: string;
    region?: string;
    bucket: string;
    prefix?: string;
    forcePathStyle?: boolean;
    storageClass?: 'STANDARD' | 'STANDARD_IA' | 'GLACIER_IR' | 'GLACIER' | 'DEEP_ARCHIVE';
    retrieval?: { tier?: 'Expedited' | 'Standard' | 'Bulk'; days?: number };
  };
  /** s3: the NAME of an entry in HSM's credentials Secret. Never the credential. */
  credentialRef?: string;
  /** How fast files come back from here; what a restore's ETA is worked out from (EP-36.1). Only on a near-line or offline target. Unset: near-line 100 MB/s with no delay, offline 100 MB/s after 300 s, or for an archive class after the longest its retrieval tier takes. */
  restore?: { delaySec: number; mbPerSec: number };
  /** New files of this tier go here, for this target's scope. */
  isDefault?: boolean;
  enabled?: boolean;
}

export type StorageTarget = StorageTargetInput & {
  id: string;
  channelId?: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

/** RFC 9457 Problem Details, served as application/problem+json, with the platform's keys kept: `code` is the machine key (a closed enum), `message` the text. `type` is https://atlas.example/problems/<code>, `title` constant per code, `detail` equals `message`, `instance` is urn:atlas:correlation:<correlationId>. */
export interface Error {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;
  code:
    | 'VALIDATION'
    | 'UNAUTHORIZED'
    | 'FORBIDDEN'
    | 'NOT_FOUND'
    | 'CONFLICT'
    | 'PAYLOAD_TOO_LARGE'
    | 'RATE_LIMITED'
    | 'UNAVAILABLE'
    | 'INTERNAL';
  message: string;
  details?: unknown;
  correlationId?: string;
}
