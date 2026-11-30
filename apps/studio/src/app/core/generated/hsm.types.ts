// GENERATED FROM docs/architecture/openapi/hsm.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: HSM's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

export type Ulid = string;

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
    tier: Tier;
    status: 'available' | 'restoring' | 'missing' | 'quarantined';
  };
  checksum: { algorithm: 'sha256'; value: string };
  sizeBytes: number;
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
  replicas: { targetId: string; path: string; tier: Tier; sizeBytes: number; createdAt: string }[];
}

/** A file operation, leased by a worker. A retry is an idempotent restart; a refusal dead-letters at once. */
export interface Operation {
  id: Ulid;
  channelId: string;
  /** Tier 0. release: HSM removing bytes nothing references — queued in the transaction that made them unreferenced. */
  kind: 'copy' | 'move' | 'delete' | 'release';
  fileId?: Ulid;
  assetId?: Ulid;
  toTargetId?: string;
  /** Tier 0 — the lease's state machine. */
  state: 'queued' | 'running' | 'completed' | 'failed' | 'dead-letter';
  attempts: number;
  retryAt?: string;
  bytesDone: number;
  bytesTotal?: number;
  progress: number;
  error?: string;
  requestedBy: string;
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
  };
  /** s3: the NAME of an entry in HSM's credentials Secret. Never the credential. */
  credentialRef?: string;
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
