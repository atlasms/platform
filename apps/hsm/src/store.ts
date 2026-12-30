// HSM's store: a port with two adapters (sqlite for the suites, Postgres in production), held to one
// conformance suite driven through the service — the MAM/MTS shape.
//
// Every write that must be exactly-once is a compare-and-set here, because two HSM replicas (or two
// workers) can race for the same row: a placement inserts a file only if no live one exists for its
// (asset, kind, variant), or replaces it only at the version it read; a worker leases an operation
// only in the state it saw. Nothing reads back inside a transaction (AGENTS.md §6).

import type { StoredSetting } from '@atlas/data';
import type { OutboxRecord } from '@atlas/messaging';
import type { FileEntry, FileKind, Replica, Tier } from './file.ts';
import type { Operation, OperationState, WorkLane } from './operation.ts';
import type { RestoreRequest, RestoreState } from './restore.ts';
import type { StorageTarget } from './targets.ts';
import type { Airing, Retention, TierPolicy } from './tiering.ts';

/** A file below online, and when it airs next. */
export interface FileToAir {
  file: FileEntry;
  airsAt: string;
}

export interface HsmStore {
  transaction<T>(fn: (tx: HsmTx) => Promise<T>): Promise<T>;
  file(id: string): Promise<FileEntry | undefined>;
  /** The LIVE file of (asset, kind, variant), if any. */
  liveFile(assetId: string, kind: FileKind, variant?: string): Promise<FileEntry | undefined>;
  /**
   * The channel an asset's live files belong to, if it has any (#577). An asset's files never span
   * channels — the first file fixes the channel — so any one live file answers; `undefined` when the
   * asset has no live file. Used to refuse a placement into a second channel, whatever the kind.
   */
  assetChannel(assetId: string): Promise<string | undefined>;
  /** An asset's live files in a channel, by kind then variant. */
  filesOf(channelId: string, assetId: string): Promise<FileEntry[]>;
  replicasOf(fileId: string): Promise<Replica[]>;
  target(id: string): Promise<StorageTarget | undefined>;
  /** The targets a channel can see: its own and the platform-wide, by name. */
  targets(channelId: string | undefined): Promise<StorageTarget[]>;
  /** Where a channel's new files of a tier go: its own enabled default, else the platform's. */
  defaultTarget(channelId: string, tier: Tier): Promise<StorageTarget | undefined>;
  operation(id: string): Promise<Operation | undefined>;
  /**
   * Operations a worker may take now: queued, or failed or waiting with `retryAt` passed. Restores
   * first, then oldest first; with a `lane`, only that lane's.
   */
  operationsDue(now: string, limit: number, lane?: WorkLane): Promise<Operation[]>;
  /** Running operations whose lease has lapsed — a worker died holding them. */
  operationsLapsed(now: string): Promise<Operation[]>;
  /**
   * A running operation's progress, and its lease extended — by its holder only. `false`: the lease
   * is no longer this holder's, and the worker must stop.
   */
  progress(id: string, holder: string, bytesDone: number, leaseUntil: string): Promise<boolean>;
  restore(id: string): Promise<RestoreRequest | undefined>;
  /** Every request still restoring, oldest first — for one asset, or all of them. */
  openRestores(assetId?: string): Promise<RestoreRequest[]>;
  /** A channel's requests, newest first. */
  restores(filter: {
    channelId: string;
    state?: RestoreState;
    limit: number;
  }): Promise<RestoreRequest[]>;
  /** Bytes still to be read by unfinished restores, by the target they are read from. */
  restoreBacklog(): Promise<Map<string, number>>;
  tierPolicy(id: string): Promise<TierPolicy | undefined>;
  /** One channel's policies, or every channel's, by channel then name. */
  tierPolicies(channelId?: string): Promise<TierPolicy[]>;
  /**
   * A channel's live, available files of these kinds and tiers, by id after `after`, leaving out one
   * with an unfinished operation, or whose last operation was given up after `givenUpSince`.
   */
  tierCandidates(filter: {
    channelId: string;
    kinds: readonly FileKind[];
    tiers: readonly Tier[];
    after?: string;
    givenUpSince: string;
    limit: number;
  }): Promise<FileEntry[]>;
  /** Moves the channel's policies planned that have not ended. */
  plannedMoves(channelId: string): Promise<number>;
  /** The channel's airings of these assets, past and ahead. */
  airingsOf(channelId: string, assetIds: readonly string[]): Promise<Airing[]>;
  retentionOf(assetIds: readonly string[]): Promise<Retention[]>;
  /**
   * Live, available files below online that an item airs after `now` and by `until`, with the soonest
   * such airing, soonest first. Left out: a file with an unfinished operation, and one whose restore
   * was given up after `givenUpSince`.
   */
  filesToAir(filter: {
    now: string;
    until: string;
    givenUpSince: string;
    limit: number;
  }): Promise<FileToAir[]>;
  /**
   * Take, or renew, the lease on a task one replica runs at a time (the planner). `false`: another
   * holds it.
   */
  takeLease(name: string, holder: string, now: string, until: string): Promise<boolean>;
  /** HSM's settings rows (EP-33.2's table) that reach a caller in this channel. */
  settings(filter: { channelId: string; userId?: string }): Promise<StoredSetting[]>;
  setting(key: string, level: string, scopeId: string): Promise<StoredSetting | undefined>;
  /** The area's config version: the sum of its rows' versions. */
  configVersion(): Promise<number>;
  close(): Promise<void>;
}

export interface HsmTx {
  /**
   * Insert a file (no `ifVersion`): `false` if a live file of its (asset, kind, variant) exists.
   * Replace one (`ifVersion`): `false` if it is not at that version.
   */
  putFile(file: FileEntry, ifVersion?: number): Promise<boolean>;
  putReplica(replica: Replica): Promise<void>;
  deleteReplicas(fileId: string): Promise<void>;
  /** The replica of a file on one target. */
  deleteReplica(fileId: string, targetId: string): Promise<void>;
  /** Insert a policy (no `ifVersion`) or replace it at a version. */
  putTierPolicy(policy: TierPolicy, ifVersion?: number): Promise<boolean>;
  /** A schedule's airings, replacing what was known — unless a later version of it is already here. */
  putAirings(
    schedule: { id: string; channelId: string; version: number },
    airings: readonly Airing[],
  ): Promise<void>;
  /**
   * What MAM said of an asset at a moment. A field that is named, even as undefined, replaces what
   * was said before that moment; one that is not named is left.
   */
  putRetention(change: {
    assetId: string;
    channelId: string;
    at: string;
    keepDuration?: { value: string | undefined };
    allowedBroadcastCount?: { value: number | undefined };
  }): Promise<void>;
  /** A purged asset's retention goes with its files. */
  deleteRetention(assetId: string): Promise<void>;
  /** Insert a restore request (no `ifVersion`) or replace it at a version. */
  putRestore(request: RestoreRequest, ifVersion?: number): Promise<boolean>;
  /** Insert (no `ifVersion`; `false` if the id exists) or replace at a version. */
  putTarget(target: StorageTarget, ifVersion?: number): Promise<boolean>;
  /** `false` if an operation with this id exists — the caller's retry, which is fine. */
  insertOperation(op: Operation): Promise<boolean>;
  /** Write an operation only if it is in `ifState` (and, when given, held by `ifHolder`). */
  putOperation(op: Operation, ifState: OperationState, ifHolder?: string): Promise<boolean>;
  enqueue(record: OutboxRecord): Promise<void>;
  /**
   * The consumer's durable dedup mark, in this transaction (EP-24.6: HSM's first consumer,
   * `asset.deleted`); `false`: the message was seen.
   */
  markSeen(messageId: string): Promise<boolean>;
  /** Write a settings row (compare-and-set on `ifVersion`); the area's config version after it. */
  putSetting(row: Omit<StoredSetting, 'area'>, ifVersion?: number): Promise<number>;
}
