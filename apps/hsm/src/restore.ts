// Restores (EP-36.1; FR-HSM-3, hsm.md §13d): bringing an asset's files back online, with an ETA.
//
// A request covers one asset's files that are below online. Each file is one `restore` operation on
// the ordinary queue (operation.ts): its bytes are copied to the channel's online target, verified,
// and the ledger points there. The lower copy is KEPT, as a replica, so sending the file down again
// is a verification and not a second copy, and a corrupt online copy has something to be repaired from.
//
// The request itself moves no bytes. It is settled from its operations' states by a pass the worker
// runs (`HsmService.settleRestores`), so two files finishing at once cannot each see the other as
// unfinished and leave the request open.

import {
  DEFAULT_RETRIEVAL,
  S3_ARCHIVE_CLASSES,
  type S3Retrieval,
  type S3StorageClass,
} from './driver-s3.ts';
import type { FileKind, Tier } from './file.ts';
import type { StorageTarget } from './targets.ts';

export const RESTORE_STATES = ['restoring', 'completed', 'failed'] as const;
export type RestoreState = (typeof RESTORE_STATES)[number];

export interface RestoreFile {
  fileId: string;
  kind: FileKind;
  variant?: string;
  operationId: string;
  fromTargetId: string;
  fromTier: Tier;
  sizeBytes: number;
}

export interface RestoreRequest {
  id: string;
  channelId: string;
  assetId: string;
  state: RestoreState;
  files: RestoreFile[];
  /** The estimate given when it was accepted, and the moment it names. */
  etaSeconds: number;
  etaAt: string;
  /** Set once, when `etaAt` passed with the restore unfinished: the alert was raised. */
  overdueAt?: string;
  error?: string;
  /** A user id, or a service's name when no person asked. */
  requestedBy: string;
  /** HSM asked, for this airing (EP-36.4). */
  airsAt?: string;
  correlationId?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

/** How fast bytes come back from a target: a fixed delay, then a rate. */
export interface ReadSpeed {
  delaySec: number;
  mbPerSec: number;
}

/** What a target that says nothing is taken to do. A default, not a measurement: set it per target. */
export const DEFAULT_READ_SPEED: Record<Tier, ReadSpeed> = {
  online: { delaySec: 0, mbPerSec: 100 },
  'near-line': { delaySec: 0, mbPerSec: 100 },
  offline: { delaySec: 300, mbPerSec: 100 },
};

const HOUR = 3600;
/** The longest AWS says each retrieval takes: an ETA that is beaten is better than one missed. */
const THAW_DELAY_SEC: Partial<
  Record<S3StorageClass, Partial<Record<S3Retrieval['tier'], number>>>
> = {
  GLACIER: { Expedited: 300, Standard: 5 * HOUR, Bulk: 12 * HOUR },
  DEEP_ARCHIVE: { Standard: 12 * HOUR, Bulk: 48 * HOUR },
};

/** What a target says of its speed; else its archive class's; else its tier's default. */
export function readSpeedOf(target: Pick<StorageTarget, 'tier' | 'restore' | 's3'>): ReadSpeed {
  if (target.restore) return target.restore;
  const speed = DEFAULT_READ_SPEED[target.tier];
  const storageClass = target.s3?.storageClass;
  if (storageClass === undefined || !S3_ARCHIVE_CLASSES.includes(storageClass)) return speed;
  const { tier } = target.s3?.retrieval ?? DEFAULT_RETRIEVAL;
  return { ...speed, delaySec: THAW_DELAY_SEC[storageClass]?.[tier] ?? 48 * HOUR };
}

/**
 * Seconds until every file should be online: for each source target, its delay, then the bytes
 * already waiting to be read from it and these, at its rate. The slowest target decides, since
 * targets are read side by side.
 */
export function restoreEtaSeconds(
  files: readonly Pick<RestoreFile, 'fromTargetId' | 'sizeBytes'>[],
  targets: ReadonlyMap<string, Pick<StorageTarget, 'tier' | 'restore' | 's3'>>,
  backlog: ReadonlyMap<string, number>,
): number {
  const bytes = new Map<string, number>();
  for (const f of files) {
    bytes.set(f.fromTargetId, (bytes.get(f.fromTargetId) ?? 0) + f.sizeBytes);
  }
  let eta = 0;
  for (const [targetId, own] of bytes) {
    const target = targets.get(targetId);
    const speed = target ? readSpeedOf(target) : DEFAULT_READ_SPEED.offline;
    const total = own + (backlog.get(targetId) ?? 0);
    eta = Math.max(eta, speed.delaySec + total / (speed.mbPerSec * 1_000_000));
  }
  return Math.ceil(eta);
}

/** Seconds left of an accepted restore's estimate, never below 0. */
export const secondsLeft = (request: RestoreRequest, now: Date): number =>
  Math.max(0, Math.ceil((Date.parse(request.etaAt) - now.getTime()) / 1000));

/** The answer to asking for a restore (hsm.yaml `RestoreAccepted`). */
export function acceptedView(request: RestoreRequest | undefined, now: Date): object {
  if (!request) return { etaSeconds: 0, files: [] };
  return {
    restoreRequestId: request.id,
    etaSeconds: secondsLeft(request, now),
    etaAt: request.etaAt,
    files: request.files,
  };
}

/** The request on the wire (hsm.yaml `RestoreRequest`). */
export function restoreView(request: RestoreRequest): object {
  const { correlationId: _c, ...rest } = request;
  void _c;
  return rest;
}
