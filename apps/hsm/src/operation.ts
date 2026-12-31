// File operations (EP-14.3, EP-14.5; ADR-0009 §5) — a TABLE, leased by compare-and-set, the MTS
// queue's shape.
//
//   copy     a verified replica of a file on another target; the file itself does not change
//   move     the file to another target (and tier): copy, verify, compare-and-set the ledger to the
//            new place, then release the old bytes
//   delete   the file leaves the ledger's live set (the row keeps `deletedAt`); its bytes and
//            replicas are released
//   restore  a file below online brought back (EP-36.1): copy, verify, compare-and-set the ledger to
//            the online place, and KEEP the lower copy as a replica. INTERNAL: queued by a restore
//            request (restore.ts), which is what a caller asks for
//   repair   a quarantined file's bytes written again, from a replica that still matches the ledger
//            (EP-36.5). INTERNAL: queued for any quarantined file that has a replica
//   export   a file copied to a control-room destination (EP-31.7; export.ts), which is not a storage
//            target: the ledger does not change. INTERNAL: queued by a playout export
//   publish  that export's playlist written, once every file of it is there. INTERNAL
//   release  remove bytes nothing references any more. INTERNAL: queued in the same transaction
//            that made the bytes unreferenced (a replacement, a move, a delete) — the only way
//            bytes are ever removed, so a crash can leak bytes but never lose referenced ones
//
// A retry is an idempotent restart: a copy's destination key is derived from the operation id, so a
// second attempt overwrites its own partial work and nothing else.

export const OPERATION_KINDS = [
  'copy',
  'move',
  'delete',
  'release',
  'restore',
  'repair',
  'export',
  'publish',
] as const;
export type OperationKind = (typeof OPERATION_KINDS)[number];
/** What a service may ask for; the others are HSM's own. */
export const REQUESTABLE_KINDS = ['copy', 'move', 'delete'] as const;
export const OPERATION_STATES = [
  'queued',
  'running',
  // An archive was asked to thaw the bytes (EP-36.2): nobody holds it, and `retryAt` is when to ask
  // again. No attempt is spent, since nothing failed.
  'waiting',
  'completed',
  'failed',
  'dead-letter',
] as const;
export type OperationState = (typeof OPERATION_STATES)[number];

/**
 * Which operations a worker loop takes. Restores have their own, so a person waiting for a file is
 * never behind a day of moves; each loop is one operation at a time. A repair goes with them: its
 * file cannot be used until it is done. Exports have theirs: a channel is waiting to go on air, and
 * a slow control-room share holds up nothing else.
 */
export type WorkLane = 'restore' | 'export' | 'other';

const LANE_OF: Record<OperationKind, WorkLane> = {
  restore: 'restore',
  repair: 'restore',
  export: 'export',
  publish: 'export',
  copy: 'other',
  move: 'other',
  delete: 'other',
  release: 'other',
};

/** The kinds a lane takes; without one, every kind. */
export const kindsOf = (lane?: WorkLane): OperationKind[] =>
  OPERATION_KINDS.filter((kind) => lane === undefined || LANE_OF[kind] === lane);

/** How often a thaw is checked. An archive takes minutes to days; its answer is one request. */
export const THAW_POLL_MS = 5 * 60_000;
/** Longer than the slowest retrieval any archive class offers (48 h): it is not coming. */
export const THAW_LIMIT_MS = 7 * 24 * 3_600_000;

export const MAX_ATTEMPTS = 3;

export interface Operation {
  id: string;
  channelId: string;
  kind: OperationKind;
  /** copy/move/delete: the file. */
  fileId?: string;
  assetId?: string;
  /** restore: where its bytes are read from — what the next restore's ETA waits behind. */
  fromTargetId?: string;
  /** copy/move/restore: where to. */
  toTargetId?: string;
  /** release: the bytes. */
  release?: { targetId: string; path: string };
  /** export/publish: the playout export it is part of. */
  exportId?: string;
  state: OperationState;
  attempts: number;
  /** The worker holding the lease, and until when. */
  holder?: string;
  leaseUntil?: string;
  /** failed: when the next attempt may start. waiting: when to ask the archive again. */
  retryAt?: string;
  /** When an archive was first asked for the bytes. */
  thawRequestedAt?: string;
  bytesDone: number;
  bytesTotal?: number;
  error?: string;
  requestedBy: string;
  /** The tier policy that planned it (EP-36.3): asked again before the bytes leave. */
  policyId?: string;
  /** Why HSM queued it itself. */
  reason?: string;
  /** completed without moving anything: why. */
  note?: string;
  correlationId?: string;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

/** The operation on the wire (hsm.yaml `Operation`): the lease is the workers' business. */
export function operationView(op: Operation): object {
  const { holder: _h, leaseUntil: _l, ...rest } = op;
  void _h;
  void _l;
  return {
    ...rest,
    progress: op.bytesTotal
      ? Math.min(1, op.bytesDone / op.bytesTotal)
      : op.state === 'completed'
        ? 1
        : 0,
  };
}

/** 30 s, doubling, capped at 10 minutes — MTS's schedule. */
export function backoffMs(attempts: number): number {
  return Math.min(30_000 * 2 ** Math.max(0, attempts - 1), 600_000);
}

/** A failure that no retry can fix — dead-letter at once. */
export class OperationRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'OperationRefusal';
  }
}
