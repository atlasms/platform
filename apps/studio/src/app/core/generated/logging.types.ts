// GENERATED FROM docs/architecture/openapi/logging-analytics.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: Logging's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

/** Measure name -> number. Null is not zero — nothing in the bucket said it, such as an average of no jobs. */
export type ReportValues = Record<string, number | null>;

export interface Report {
  name: string;
  channelId: string;
  from: string;
  to: string;
  /** hour or day. */
  bucket: string;
  timeZone: string;
  totals: ReportValues;
  /** In order, every one present, the empty ones too. The first and last are as short as the period makes them, and a day the clocks change on is 23 or 25 hours. */
  buckets: { start: string; values: ReportValues }[];
  /** The period by one thing that matters, the largest first; at most 200 rows. */
  breakdown?: { by: string; rows: { key: string; values: ReportValues; lastAt?: string }[] };
}

export interface RetentionPolicyInput {
  /** How long a record stays in the search index. Older records are read from the system of record — slower, never gone. */
  hotDays: number;
  /** How long a record is kept after it leaves the hot tier; 0 is forever. Recorded, and acted on once there is a cold tier to move records to (object storage, EP-14) — until then every record is kept. */
  coldDays: number;
  /** Pauses every tier move for the channel while set. */
  legalHold?: boolean;
}

export type RetentionPolicy = RetentionPolicyInput & {
  channelId: string;
  legalHold: boolean;
  version: number;
  updatedAt: string;
  updatedBy: string;
  defaults: boolean;
};

export interface LogQuery {
  types?: string[];
  correlationId?: string;
  actorId?: string;
  from?: string;
  to?: string;
  before?: number;
  limit?: number;
}

/** One envelope as appended to the log — the record itself, and its place in the channel's hash chain. */
export interface AuditEvent {
  messageId: string;
  channelId: string;
  /** Position in the channel's chain; the browse cursor. */
  seq: number;
  type: string;
  occurredAt: string;
  actorKind?: 'service' | 'user';
  actorId?: string;
  correlationId?: string;
  payload: unknown;
  prevHash: string;
  hash: string;
}

export interface AuditPage {
  items: AuditEvent[];
  /** Present when there may be more; pass back as `before`. Absent means the log ran out. */
  nextCursor?: number;
}

/** A structured LOG LINE from a service — not yet ingested; the sink consumes EVENTS (AuditEvent above). Kept as the shape log ingestion will normalise to (design §3 LogRecord). */
export interface LogRecord {
  at: string;
  service: string;
  level?: 'debug' | 'info' | 'warn' | 'error';
  message?: string;
  actor?: string;
  resourceType?: string;
  resourceId?: string;
  correlationId?: string;
}

export interface HistoryEntry {
  /** Monotonic per entity; an asset's `version`. */
  revision: number;
  /** The domain event audited, or the operation for a silent mutation. */
  action: string;
  actorKind?: 'service' | 'user';
  actorId?: string;
  at: string;
  correlationId?: string;
  /** Field name -> { before?, after? }. Whole values; a creation has only afters. */
  delta: Record<string, { before?: unknown; after?: unknown }>;
  /** The envelope in the audit log this revision came from. */
  messageId: string;
}

export interface HistoryDiff {
  entityType: string;
  entityId: string;
  from: number;
  to: number;
  /** False when a revision between the two is not in the log; what it changed may be missing here. */
  complete: boolean;
  /** By name. */
  fields: FieldDiff[];
}

export interface FieldDiff {
  /** A field, or a key of a structured one: `web.title`. */
  field: string;
  /** added, removed or changed. */
  change: string;
  /** What it was, when both values are short. Absent for an added field. */
  before?: unknown;
  /** What it became, when both values are short. Absent for a removed field. */
  after?: unknown;
  /** In place of the values, when either is a list, an object or text of more than one line. Three unchanged lines are kept on each side of a change. */
  lines?: DiffLine[];
}

export interface DiffLine {
  /** same, add, remove, or skip: unchanged lines left out. */
  op: string;
  /** The line. Absent for skip. */
  text?: string;
  /** Of skip: how many lines. */
  count?: number;
}

export interface History {
  entityType: string;
  entityId: string;
  revisions: HistoryEntry[];
}

/** RFC 9457 Problem Details, served as application/problem+json, with the platform's keys kept: `code` is the machine key (a closed enum — VALIDATION, UNAUTHORIZED, FORBIDDEN, NOT_FOUND, CONFLICT, PAYLOAD_TOO_LARGE, RATE_LIMITED, UNAVAILABLE, INTERNAL), `message` the text. The RFC members are derived from them: `type` is https://atlas.example/problems/<code>, `title` is constant per code, `detail` equals `message`, `instance` is urn:atlas:correlation:<correlationId>. */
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
