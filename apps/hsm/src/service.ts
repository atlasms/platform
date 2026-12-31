// HSM (EP-14; ADR-0009) — the file ledger and every operation on stored bytes.
//
// The invariants this file keeps, in the order they matter:
//   1. The ledger never points at bytes that are not there. Bytes are written, verified, and only
//      then referenced, in one transaction with the event and the audit record.
//   2. Referenced bytes are never removed. Bytes are removed only by a `release` operation, queued
//      in the transaction that made them unreferenced — a replacement, a move, a delete. A crash can
//      leak bytes (an orphan a sweep collects); it cannot lose a file.
//   3. The checksum is HSM's own, of the bytes it wrote; a producer's claim is only compared to it.
//   4. Every write the ledger sees is a compare-and-set: two replicas cannot both win.
// Streams never sit inside a transaction: bytes move first, the ledger commits after.

import { pipeline, Readable, Transform } from 'node:stream';
import {
  buildEnvelope,
  delta,
  envelopeShapeErrors,
  subjectFor,
  ulid,
  validatePayload,
  type Envelope,
  type EventPayloads,
} from '@atlas/contracts';
import { StaleSetting } from '@atlas/data';
import type { Message, OutboxRecord } from '@atlas/messaging';
import { canEnforce, type EffectivePolicy } from '@atlas/policy';
import type { SettingValue } from '@atlas/reference';
import { Conflict, Forbidden, NotFound, Unauthorized, ValidationError } from '@atlas/service-kit';
import type { SettingView, SettingsView, SettingWrite } from '@atlas/settings';
import { fsDriver, type FsDriver } from './driver-fs.ts';
import {
  digestOf,
  StorageArchived,
  StorageMissing,
  type ByteRange,
  type StorageDriver,
} from './driver.ts';
import {
  keyFor,
  type Availability,
  type AvailabilityQuery,
  type FileEntry,
  type FileKind,
  type PlacementInput,
  type Replica,
  type Tier,
} from './file.ts';
import {
  backoffMs,
  MAX_ATTEMPTS,
  OperationRefusal,
  REQUESTABLE_KINDS,
  THAW_LIMIT_MS,
  THAW_POLL_MS,
  type Operation,
  type OperationKind,
  type WorkLane,
} from './operation.ts';
import {
  restoreEtaSeconds,
  type RestoreFile,
  type RestoreRequest,
  type RestoreState,
} from './restore.ts';
import type { ExportFile, ExportRequest, PlayoutExport } from './export.ts';
import { parseExportDestinations, type ExportDestination } from './export-destinations.ts';
import { exportKey, playoutPath, type PlayoutFile, type PlayoutFilesRequest } from './playout.ts';
import { hsmSettingsAdmin } from './settings.ts';
import { lastFiring } from './cron.ts';
import {
  Pace,
  readCopy,
  SweepLeaseLost,
  type StoredCopy,
  type SweepOutcome,
  type SweepStep,
} from './sweep.ts';
import type { HsmStore, HsmTx } from './store.ts';
import {
  MAX_DELAY_SEC,
  type DriverFactory,
  type StorageTarget,
  type StorageTargetInput,
} from './targets.ts';
import {
  DEFAULT_AHEAD_HOURS,
  depthOf,
  nearAirHours,
  tierDecision,
  type Airing,
  type TierPolicy,
  type TierPolicyInput,
} from './tiering.ts';

export interface Caller {
  userId: string;
  channelId: string;
  policy: EffectivePolicy;
  correlationId?: string;
}

/** Who is acting when no person is: a producer's placement, the worker, the bootstrap. */
const SYSTEM = { kind: 'service' as const, id: 'hsm' };

export interface HsmServiceOptions {
  store: HsmStore;
  drivers: DriverFactory;
  now?: () => Date;
  /** How long a worker's lease lasts without progress; renewed as bytes move. */
  leaseMs?: number;
  traceHeaders?: () => Record<string, string> | undefined;
  /**
   * Where this pod's storage is mounted (`ATLAS_HSM_FS_BASE`): an export destination's root must
   * lie under it (EP-31.10). Default `/storage`.
   */
  fsBase?: string;
  /** Reaches an export destination (EP-31.7). Default: the directory it names. */
  exportDrivers?: (destination: ExportDestination) => FsDriver;
}

export interface OperationRequest {
  /** The caller's id for the request: a retry with the same id is the same operation. */
  id?: string;
  kind: OperationKind;
  fileId: string;
  toTargetId?: string;
}

/** Why a read could not be served: a 409 when the bytes are missing or archived, else the error. */
function unreadable(err: unknown, kind: FileKind, assetId: string): unknown {
  if (err instanceof StorageMissing) {
    return new Conflict(`the ledger's bytes for ${kind} of asset ${assetId} are missing`);
  }
  if (err instanceof StorageArchived) {
    return new Conflict(`the ${kind} file of asset ${assetId} is archived — restore it first`);
  }
  return err;
}

/** Which stored copy a `checksum.*` event is about. */
const copyFacts = ({ file, replica }: StoredCopy) => ({
  assetId: file.assetId,
  rendition: file.kind,
  fileId: file.id,
  ...(file.variant !== undefined ? { variant: file.variant } : {}),
  targetId: (replica ?? file.storage).targetId,
  tier: (replica ?? file.storage).tier,
  replica: replica !== undefined,
});

/** A file moved on between a read and its compare-and-set: the transaction writes nothing. */
class ChangedUnderneath extends Error {}

/** There is nothing left for an operation to do: it completes, saying why, and moves nothing. */
class NothingToDo extends Error {}

/** Unfinished moves one channel's policies may have queued at once: a bound, not a rate. */
const PLANNED_AT_ONCE = 100;
/** A move that was given up is not planned again for this long. */
const GIVEN_UP_REST_MS = 24 * 3_600_000;
const CANDIDATES_PAGE = 500;
/** A restore for air that was given up is tried again after this long: the airing does not wait. */
const PRE_RESTORE_REST_MS = 3_600_000;
/** How far past near air a slow restore is looked for: the longest delay a target may have, 7 days. */
const PRE_RESTORE_REACH_MS = MAX_DELAY_SEC * 1000;
const PRE_RESTORE_PAGE = 2000;
const DAY_MS = 24 * 3_600_000;
/** The sweep's lease: renewed while a copy is read, however long that takes. */
const SWEEP_LEASE_MS = 2 * 60_000;
/** A storage target that did not answer is left alone this long. */
const TARGET_DOWN_REST_MS = 10 * 60_000;
const REPAIRS_AT_ONCE = 100;
/** A copy's time is the one the playlist states, as far as a share keeps it: FAT keeps two seconds. */
const SAME_TIME_MS = 2000;
const LOOKUPS_AT_ONCE = 32;

export class HsmService {
  private readonly store: HsmStore;
  private readonly drivers: DriverFactory;
  private readonly now: () => Date;
  private readonly leaseMs: number;
  private readonly traceHeaders: () => Record<string, string> | undefined;
  private readonly fsBase: string;
  private readonly exportDrivers: (destination: ExportDestination) => FsDriver;
  /** The sweep's speed limit, over every copy this replica reads. */
  private readonly pace = new Pace();
  /** Targets the sweep found unreachable, and until when it leaves them. */
  private readonly downUntil = new Map<string, number>();

  constructor(options: HsmServiceOptions) {
    this.store = options.store;
    this.drivers = options.drivers;
    this.now = options.now ?? (() => new Date());
    this.leaseMs = options.leaseMs ?? 60_000;
    this.traceHeaders = options.traceHeaders ?? (() => undefined);
    this.fsBase = options.fsBase ?? '/storage';
    this.exportDrivers = options.exportDrivers ?? (({ root }) => fsDriver(root));
  }

  // --- export destinations (EP-31.10; export-destinations.ts) -------------------------------------

  /** The deployment's allow-list, read fresh: a change applies at the next ask. */
  async exportDestinations(): Promise<ExportDestination[]> {
    // Deployment rows are every channel's; any channel id reads them.
    const rows = await this.store.settings({ channelId: '' });
    const value = hsmSettingsAdmin.resolve('export.destinations', rows, {}).value;
    return parseExportDestinations(typeof value === 'string' ? value : '', this.fsBase);
  }

  /** A destination this channel may export to. Not listed and another channel's read the same. */
  private async exportDestination(name: string, channelId: string): Promise<ExportDestination> {
    const found = (await this.exportDestinations()).find((d) => d.name === name);
    if (!found || !found.channels.includes(channelId)) {
      throw new ValidationError(
        `destination ${name} is not an export destination for channel ${channelId}`,
      );
    }
    return found;
  }

  /**
   * What a playlist may say of each file (EP-31.8 ◆; playout.ts): where its copy will be from the
   * playout host's side, and what MTS measured. Read-only: nothing is copied. Another channel's file
   * is not found, exactly as a missing one.
   */
  async playoutFiles(request: PlayoutFilesRequest): Promise<PlayoutFile[]> {
    await this.exportDestination(request.destination, request.channelId);
    const answers: PlayoutFile[] = [];
    // A few hundred indexed lookups; sequential keeps one request from taking the pool.
    for (const q of request.files) {
      const file = await this.store.liveFile(q.assetId, q.kind, q.variant);
      if (!file || file.channelId !== request.channelId) {
        answers.push({ ...q, found: false });
        continue;
      }
      const key = exportKey(file);
      answers.push({
        ...q,
        found: true,
        fileId: file.id,
        tier: file.storage.tier,
        status: file.storage.status,
        ...(key !== undefined ? { path: playoutPath(request.pathRewrite, key) } : {}),
        // Not when the bytes came to this tier, which a move changes: the playout takes a newer time
        // for a changed file.
        modifiedAt: file.createdAt,
        sha256: file.checksum.value,
        sizeBytes: file.sizeBytes,
        ...(file.technical !== undefined ? { technical: file.technical } : {}),
      });
    }
    return answers;
  }

  // --- playout exports (EP-31.7 ◆; export.ts) -------------------------------------------------------

  /**
   * Carry a playlist and every file it names to a control room. Idempotent by the caller's id: the
   * same id again is the same export, as it now is. Refused whole, before anything is copied, when a
   * file is not the one the playlist was written from, or would not be where the playlist says.
   */
  async requestExport(request: ExportRequest, correlationId?: string): Promise<PlayoutExport> {
    for (let attempt = 0; attempt < 3; attempt++) {
      const known = await this.store.playoutExport(request.id);
      if (known) {
        if (known.channelId !== request.channelId || known.scheduleId !== request.scheduleId) {
          throw new Conflict(`export ${request.id} is of another schedule`);
        }
        return known;
      }
      const started = await this.startExport(request, correlationId);
      if (started) return started;
    }
    throw new Conflict(`the exports to ${request.destination} are changing; try again`);
  }

  /** `undefined`: another export got in between, and the caller looks again. */
  private async startExport(
    request: ExportRequest,
    correlationId?: string,
  ): Promise<PlayoutExport | undefined> {
    const { id, channelId, scheduleId, destination, format, playlist } = request;
    await this.exportDestination(destination, channelId);
    const files = await this.filesToExport(request);
    const at = this.now().toISOString();
    const operation = (of: ExportFile): Operation => ({
      id: of.operationId,
      channelId,
      kind: 'export',
      exportId: id,
      fileId: of.fileId,
      assetId: of.assetId,
      state: 'queued',
      attempts: 0,
      bytesDone: 0,
      bytesTotal: of.sizeBytes,
      requestedBy: 'scheduling',
      ...(correlationId !== undefined ? { correlationId } : {}),
      createdAt: at,
      updatedAt: at,
    });
    const playlistKey = `${channelId}/${playlist.name}`;
    const older = await this.store.openPlayoutExports({ destination, playlistKey });
    const waitsFor = older.flatMap((e) => [
      ...(e.waitsFor ?? []),
      ...(e.publishOperationId !== undefined ? [e.publishOperationId] : []),
    ]);
    const started: PlayoutExport = {
      id,
      channelId,
      scheduleId,
      destination,
      format,
      playlistKey,
      files,
      state: 'copying',
      ...(waitsFor.length > 0 ? { waitsFor } : {}),
      ...(correlationId !== undefined ? { correlationId } : {}),
      version: 1,
      createdAt: at,
      updatedAt: at,
    };
    try {
      await this.store.transaction(async (tx) => {
        for (const e of older) {
          const ended = this.exportEnded(e, `a newer export, ${id}, writes the same playlist`);
          if (!(await tx.putPlayoutExport(ended, e.version))) throw new ChangedUnderneath();
          await tx.enqueue(this.exportAudit(ended, e, 'playout-export.superseded'));
          await tx.enqueue(this.exportFailedEvent(ended));
        }
        if (!(await tx.insertPlayoutExport(started, playlist.text))) throw new ChangedUnderneath();
        for (const file of files) {
          const op = operation(file);
          await tx.insertOperation(op);
          await tx.enqueue(this.operationAudit(op, undefined, 'file-operation.queued'));
        }
        await tx.enqueue(this.exportAudit(started, undefined, 'playout-export.requested'));
      });
    } catch (err) {
      if (err instanceof ChangedUnderneath) return undefined;
      throw err;
    }
    return started;
  }

  /** Each file once, held to what the playlist says of it: its bytes, and where they will be. */
  private async filesToExport(request: ExportRequest): Promise<ExportFile[]> {
    const files = new Map<string, ExportFile>();
    const problems: string[] = [];
    for (const asked of request.files) {
      const name = `the ${asked.kind} file of asset ${asked.assetId}`;
      const file = await this.store.liveFile(asked.assetId, asked.kind);
      if (!file || file.channelId !== request.channelId) {
        problems.push(`${name} is not in storage`);
        continue;
      }
      if (file.checksum.value !== asked.sha256) {
        problems.push(`${name} was replaced after the playlist was written`);
        continue;
      }
      const { tier, status } = file.storage;
      if (tier !== 'online' || status !== 'available') {
        problems.push(`${name} is ${status} on ${tier} storage`);
        continue;
      }
      const key = exportKey(file);
      const path = key === undefined ? undefined : playoutPath(request.pathRewrite, key);
      if (key === undefined || path !== asked.path) {
        problems.push(`${name} would be at ${path ?? 'no path'}, not at ${asked.path}`);
        continue;
      }
      files.set(file.id, {
        fileId: file.id,
        assetId: file.assetId,
        kind: file.kind,
        sha256: file.checksum.value,
        sizeBytes: file.sizeBytes,
        modifiedAt: file.createdAt,
        key,
        operationId: ulid(),
      });
    }
    if (problems.length > 0) throw new Conflict(`cannot be exported: ${problems.join('; ')}`);
    return [...files.values()];
  }

  /** How many files a replica sends to control rooms at once: `export.concurrency`, read fresh. */
  async exportConcurrency(): Promise<number> {
    const rows = await this.store.settings({ channelId: '' });
    return Number(hsmSettingsAdmin.resolve('export.concurrency', rows, {}).value);
  }

  /**
   * Move every open export on from what its operations have come to: the playlist queued once every
   * file is there, the export completed once the playlist is. A pass, as `settleRestores` is, and
   * safe on every replica at once: each step is a compare-and-set.
   */
  async settleExports(): Promise<{ completed: number; failed: number }> {
    const tally = { completed: 0, failed: 0 };
    for (const e of await this.store.openPlayoutExports()) {
      const wanted =
        e.state === 'copying' ? e.files.map((f) => f.operationId) : [e.publishOperationId!];
      const ops = new Map((await this.store.operationsOf(wanted)).map((op) => [op.id, op]));
      const lost = wanted.filter((id) => {
        const state = ops.get(id)?.state;
        return state === undefined || state === 'dead-letter';
      });
      if (lost.length > 0) {
        const reasons = lost.map((id) => {
          const op = ops.get(id);
          const what = op?.assetId !== undefined ? `asset ${op.assetId}` : 'the playlist';
          return `${what}: ${op?.error ?? 'its operation is gone'}`;
        });
        if (await this.failExport(e, reasons.join('; '))) tally.failed++;
        continue;
      }
      if (![...ops.values()].every((op) => op.state === 'completed')) continue;
      if (e.state === 'copying') await this.publishExport(e);
      else if (await this.completeExport(e)) tally.completed++;
    }
    return tally;
  }

  /** Every file is there: queue the playlist. */
  private async publishExport(e: PlayoutExport): Promise<void> {
    // The writer of an export this one replaced may still be at it, and would write over ours.
    const writers = await this.store.operationsOf(e.waitsFor ?? []);
    if (writers.some((op) => op.state === 'running')) return;
    const at = this.now().toISOString();
    const op: Operation = {
      id: ulid(),
      channelId: e.channelId,
      kind: 'publish',
      exportId: e.id,
      state: 'queued',
      attempts: 0,
      bytesDone: 0,
      requestedBy: 'scheduling',
      ...(e.correlationId !== undefined ? { correlationId: e.correlationId } : {}),
      createdAt: at,
      updatedAt: at,
    };
    const next: PlayoutExport = {
      ...e,
      state: 'publishing',
      publishOperationId: op.id,
      version: e.version + 1,
      updatedAt: at,
    };
    await this.store.transaction(async (tx) => {
      if (!(await tx.putPlayoutExport(next, e.version))) return; // another replica's
      await tx.insertOperation(op);
      await tx.enqueue(this.operationAudit(op, undefined, 'file-operation.queued'));
    });
  }

  private async completeExport(e: PlayoutExport): Promise<boolean> {
    const at = this.now().toISOString();
    const done: PlayoutExport = {
      ...e,
      state: 'completed',
      version: e.version + 1,
      updatedAt: at,
      completedAt: at,
    };
    return this.store.transaction(async (tx) => {
      if (!(await tx.putPlayoutExport(done, e.version))) return false;
      await tx.enqueue(this.exportAudit(done, e, 'playout-export.completed'));
      await tx.enqueue(
        this.record('playout.export.completed', e.channelId, e.correlationId, {
          scheduleId: e.scheduleId,
          exportId: e.id,
          destination: e.destination,
          format: e.format,
          fileCount: e.files.length,
          sizeBytes: e.files.reduce((sum, f) => sum + f.sizeBytes, 0),
          durationSeconds: Math.max(
            0,
            Math.round((Date.parse(at) - Date.parse(e.createdAt)) / 1000),
          ),
        } satisfies EventPayloads['playout.export.completed']),
      );
      return true;
    });
  }

  private async failExport(e: PlayoutExport, reason: string): Promise<boolean> {
    const failed = this.exportEnded(e, reason);
    return this.store.transaction(async (tx) => {
      if (!(await tx.putPlayoutExport(failed, e.version))) return false;
      await tx.enqueue(this.exportAudit(failed, e, 'playout-export.failed'));
      await tx.enqueue(this.exportFailedEvent(failed));
      await tx.enqueue(
        this.record('alert.raised', e.channelId, e.correlationId, {
          alertId: ulid(),
          source: 'hsm',
          kind: 'playout-export-failed',
          severity: 'critical',
          subjectRef: { entityType: 'schedule', entityId: e.scheduleId },
          message:
            `A schedule did not reach ${e.destination}, which still has the playlist it had before. The reason: ${failed.error}`.slice(
              0,
              1000,
            ),
          raisedAt: failed.updatedAt,
        } satisfies EventPayloads['alert.raised']),
      );
      return true;
    });
  }

  private exportEnded(e: PlayoutExport, reason: string): PlayoutExport {
    const at = this.now().toISOString();
    return {
      ...e,
      state: 'failed',
      error: reason.slice(0, 2000),
      version: e.version + 1,
      updatedAt: at,
      completedAt: at,
    };
  }

  private exportFailedEvent(e: PlayoutExport): OutboxRecord {
    return this.record('playout.export.failed', e.channelId, e.correlationId, {
      scheduleId: e.scheduleId,
      exportId: e.id,
      destination: e.destination,
      format: e.format,
      reason: e.error!,
    } satisfies EventPayloads['playout.export.failed']);
  }

  private exportAudit(
    after: PlayoutExport,
    before: PlayoutExport | undefined,
    action: string,
  ): OutboxRecord {
    return this.record('audit.recorded', after.channelId, after.correlationId, {
      entityType: 'playout-export',
      entityId: after.id,
      revision: after.version,
      action,
      origin: { service: 'hsm' },
      delta: delta(
        before as unknown as Record<string, unknown> | undefined,
        after as unknown as Record<string, unknown>,
      ),
    } satisfies EventPayloads['audit.recorded']);
  }

  /**
   * The export an operation is part of, and the way to its destination, asked again now: the export
   * may have ended, and an operator may have taken the destination away. What the destination says
   * of an error is told with its name in place of the directory, which stays in HSM.
   */
  private async atDestination<T>(
    op: Operation,
    state: PlayoutExport['state'],
    fn: (e: PlayoutExport, dest: FsDriver) => Promise<T>,
  ): Promise<T> {
    const e = await this.store.playoutExport(op.exportId!);
    if (!e || e.state !== state) throw new NothingToDo(`the export is ${e?.state ?? 'gone'}`);
    const destination = await this.exportDestination(e.destination, e.channelId).catch((err) => {
      if (err instanceof ValidationError) throw new OperationRefusal(err.message);
      throw err;
    });
    const dest = this.exportDrivers(destination);
    try {
      // Not made here: a share that is not mounted must not become a directory on HSM's own disk.
      await dest.probe();
      return await fn(e, dest);
    } catch (err) {
      const message = (err as Error).message;
      if (message.includes(destination.root)) {
        (err as Error).message = message.replaceAll(destination.root, `${destination.name}:`);
      }
      throw err;
    }
  }

  /** The size and the time the playlist's file has, as the destination tells them. */
  private async isThere(dest: FsDriver, wanted: PlayoutExport['files'][number]): Promise<boolean> {
    const found = await dest.stat(wanted.key);
    return (
      found?.sizeBytes === wanted.sizeBytes &&
      Math.abs(found.modifiedAt.getTime() - Date.parse(wanted.modifiedAt)) < SAME_TIME_MS
    );
  }

  /**
   * One file to the control room, under the name its content gives it. Hashed as it is written, and
   * put in place only if it matches the ledger: what does not is a corrupt SOURCE, quarantined as a
   * transfer's would be. Then (EP-31.9) it is read back from the destination and hashed again: what
   * does not match now is the destination's doing, and is tried again. No sweep will ever read it
   * there, so this is the one time anyone does before it airs. A file that is there already, read and
   * found right, is not sent again.
   */
  private async executeExport(op: Operation): Promise<void> {
    await this.atDestination(op, 'copying', async (e, dest) => {
      const wanted = e.files.find((f) => f.operationId === op.id)!;
      const file = await this.store.file(wanted.fileId);
      if (!file || file.deletedAt !== undefined || file.checksum.value !== wanted.sha256) {
        throw new OperationRefusal('the file was replaced or deleted after the schedule was sent');
      }
      if (await this.isThere(dest, wanted)) {
        const found = await this.withProgress(op, await dest.read(wanted.key), digestOf);
        if (found.sha256 === wanted.sha256) {
          await this.complete({ ...op, note: 'it was there already' }, async () => undefined);
          return;
        }
      }
      const source = await this.drivers(await this.requireTarget(file.storage.targetId));
      let stream: Readable;
      try {
        stream = await source.read(file.storage.path);
      } catch (err) {
        if (err instanceof StorageArchived) throw new OperationRefusal('the file was archived');
        if (!(err instanceof StorageMissing)) throw err;
        await this.quarantine(file, { reason: 'its bytes are missing' }, op.correlationId);
        throw new OperationRefusal('its bytes are missing from storage');
      }
      const written = await this.withProgress(op, stream, (s) =>
        dest.write(wanted.key, s, {
          modifiedAt: new Date(wanted.modifiedAt),
          sha256: wanted.sha256,
          readBack: (back) => this.withProgress(op, back, digestOf, wanted.sizeBytes),
        }),
      );
      if (written.sha256 !== wanted.sha256) {
        await this.quarantine(
          file,
          {
            reason: `its bytes hash to ${written.sha256}, not the ledger's ${wanted.sha256}`,
            actual: written.sha256,
          },
          op.correlationId,
        );
        throw new OperationRefusal('the stored file does not match its checksum');
      }
      // The playlist states the file's time, and a share may take it without a word and keep its own.
      if (!(await this.isThere(dest, wanted))) {
        throw new OperationRefusal('the destination did not keep the size and time it was given');
      }
      await this.complete(op, async () => undefined);
    });
  }

  /**
   * The playlist, last. Every file it names is looked for once more (EP-31.9): the first was copied
   * long before the last, and the share is not HSM's alone. Then it is read back as the files were, and
   * renamed into place, so the playout reads the old list or the whole new one.
   */
  private async executePublish(op: Operation): Promise<void> {
    await this.atDestination(op, 'publishing', async (e, dest) => {
      const gone: string[] = [];
      for (let i = 0; i < e.files.length; i += LOOKUPS_AT_ONCE) {
        const some = e.files.slice(i, i + LOOKUPS_AT_ONCE);
        const there = await Promise.all(some.map((file) => this.isThere(dest, file)));
        gone.push(...some.filter((_, n) => !there[n]).map((file) => file.assetId));
      }
      if (gone.length > 0) {
        const named = gone.slice(0, 20).join(', ') + (gone.length > 20 ? ', …' : '');
        throw new OperationRefusal(
          `${gone.length} of its files were removed or changed at the destination since they were copied (asset ${named})`,
        );
      }
      const text = Buffer.from((await this.store.playlistOf(e.id))!, 'utf8');
      await this.withProgress(op, Readable.from([text]), (s) =>
        dest.write(e.playlistKey, s, {
          readBack: (back) => this.withProgress(op, back, digestOf, text.length),
        }),
      );
      await this.complete(op, async () => undefined);
    });
  }

  // --- settings (EP-33.2's machinery) --------------------------------------------------------------

  /** `GET /settings/hsm`: every setting, resolved, with the rows behind it. */
  async settingsView(caller: Caller): Promise<SettingsView> {
    hsmSettingsAdmin.authorizeRead(caller);
    const [rows, configVersion] = await Promise.all([
      this.store.settings({ channelId: caller.channelId, userId: caller.userId }),
      this.store.configVersion(),
    ]);
    return hsmSettingsAdmin.view(caller, rows, configVersion);
  }

  /** `PUT /settings/hsm/{key}`: set one level, compare-and-set on `version`. */
  async putSetting(
    caller: Caller,
    key: string,
    input: { level?: unknown; scopeId?: unknown; value?: unknown },
    version: number | undefined,
  ): Promise<SettingView> {
    if (typeof input.level !== 'string') throw new ValidationError('level is required');
    if (input.scopeId !== undefined && typeof input.scopeId !== 'string') {
      throw new ValidationError('scopeId must be a string');
    }
    if (!('value' in input)) throw new ValidationError('value is required');
    const scope = hsmSettingsAdmin.scopeOf(caller, input.level, input.scopeId);
    // Read BEFORE the transaction (AGENTS.md §6) — the compare-and-set catches a write in between.
    const existing = await this.store.setting(key, scope.level, scope.scopeId);
    const write = hsmSettingsAdmin.planSet(
      caller,
      key,
      scope,
      input.value as SettingValue,
      existing,
      version,
      this.now(),
    );
    // The descriptor checks the shape; only HSM knows its storage mount. A root outside it is a
    // 422 at the write — never a destination that fails when a schedule goes to air.
    if (key === 'export.destinations' && typeof input.value === 'string') {
      try {
        parseExportDestinations(input.value, this.fsBase);
      } catch (err) {
        throw new ValidationError((err as Error).message);
      }
    }
    // The same for a schedule: the type checks that it has fields, not that they mean a time.
    if (key === 'sweep.cron' && typeof input.value === 'string') {
      if (!lastFiring(input.value, this.now())) {
        throw new ValidationError(`"${input.value}" names no day that exists`);
      }
    }
    await this.commitSetting(caller, write);
    return this.settingOf(caller, key);
  }

  /** `DELETE /settings/hsm/{key}?level=`: reset one level to inherited. */
  async resetSetting(
    caller: Caller,
    key: string,
    level: string,
    version: number | undefined,
  ): Promise<SettingView> {
    const scope = hsmSettingsAdmin.scopeOf(caller, level);
    const existing = await this.store.setting(key, scope.level, scope.scopeId);
    const write = hsmSettingsAdmin.planReset(caller, key, scope, existing, version, this.now());
    if (write) await this.commitSetting(caller, write);
    return this.settingOf(caller, key);
  }

  private async commitSetting(caller: Caller, write: SettingWrite): Promise<void> {
    const actor = { kind: 'user' as const, id: caller.userId };
    try {
      await this.store.transaction(async (tx) => {
        const configVersion = await tx.putSetting(write.row, write.ifVersion);
        await tx.enqueue(
          this.record('audit.recorded', caller.channelId, caller.correlationId, write.audit, actor),
        );
        await tx.enqueue(
          this.record(
            'config.changed',
            caller.channelId,
            caller.correlationId,
            write.changed(configVersion),
            actor,
          ),
        );
      });
    } catch (err) {
      // Another write reached this level between the read and the commit.
      if (err instanceof StaleSetting) throw new Conflict(err.message);
      throw err;
    }
  }

  private async settingOf(caller: Caller, key: string): Promise<SettingView> {
    const view = await this.settingsView(caller);
    const one = view.settings.find((v) => v.key === key);
    if (!one) throw new NotFound(`no setting "${key}" in hsm`);
    return one;
  }

  // --- placement (EP-14.3, EP-14.4) ---------------------------------------------------------------

  /**
   * Place a producer's bytes: stream them to the channel's default online target under a key no
   * placement has used, hashing as they are written; `verify(sha256)` then checks the request's
   * signature against the digest of what arrived (ADR-0009 §3) — on refusal the bytes are removed.
   * Only then does the ledger reference them, with `file.placed` and the audit, in one transaction.
   *
   * Placing the bytes a live file already has is a no-op that returns it (`created: false`); other
   * bytes replace it at the version read, and the old bytes are released.
   */
  async place(
    input: PlacementInput,
    body: Readable,
    verify: (sha256: string) => boolean,
    correlationId?: string,
  ): Promise<{ file: FileEntry; outcome: 'created' | 'replaced' | 'unchanged' }> {
    const target = await this.store.defaultTarget(input.channelId, 'online');
    if (!target) {
      body.resume(); // drain, so the connection is not left hanging
      throw new Conflict(`no online storage target for channel ${input.channelId}`);
    }
    const driver = await this.drivers(target);
    const blobId = ulid();
    const path = keyFor(input, blobId);
    const written = await driver.write(path, body);
    if (!verify(written.sha256)) {
      await driver.remove(path);
      throw new Unauthorized('signature does not match the bytes received');
    }

    const current = await this.store.liveFile(input.assetId, input.kind, input.variant);
    // An asset belongs to ONE channel, fixed by its first file (#577). Refuse a placement into any
    // other channel whatever the kind — not only when a live file of this (kind, variant) already
    // exists there — or the ledger would hold one asset id under two channels, which is how a rival
    // could get a rendition of another tenant's asset into its own channel.
    const owner = await this.store.assetChannel(input.assetId);
    if (owner !== undefined && owner !== input.channelId) {
      await driver.remove(path);
      throw new Conflict(`asset ${input.assetId} has files in another channel`);
    }
    if (
      current &&
      current.checksum.value === written.sha256 &&
      current.sizeBytes === written.sizeBytes
    ) {
      // The same bytes again — a producer's retry. Nothing changes; what was just written goes.
      await driver.remove(path);
      return { file: current, outcome: 'unchanged' };
    }

    const at = this.now().toISOString();
    const file: FileEntry = {
      id: current?.id ?? ulid(),
      channelId: input.channelId,
      assetId: input.assetId,
      kind: input.kind,
      ...(input.variant !== undefined ? { variant: input.variant } : {}),
      storage: { targetId: target.id, path, tier: target.tier, status: 'available', since: at },
      checksum: { algorithm: 'sha256', value: written.sha256 },
      sizeBytes: written.sizeBytes,
      ...(input.technical !== undefined ? { technical: input.technical } : {}),
      provenance: {
        producedBy: input.producedBy,
        ...(input.jobId !== undefined ? { jobId: input.jobId } : {}),
        ...(input.profile !== undefined ? { profile: input.profile } : {}),
      },
      version: (current?.version ?? 0) + 1,
      createdAt: current?.createdAt ?? at,
      updatedAt: at,
    };
    // Read before the transaction (AGENTS.md §6): the replicas the replaced bytes had go with them.
    const oldReplicas = current ? await this.store.replicasOf(current.id) : [];
    const committed = await this.store.transaction(async (tx) => {
      if (!(await tx.putFile(file, current?.version))) return false;
      if (current) {
        await this.queueRelease(
          tx,
          current.channelId,
          current.storage.targetId,
          current.storage.path,
          at,
        );
        for (const r of oldReplicas)
          await this.queueRelease(tx, r.channelId, r.targetId, r.path, at);
        await tx.deleteReplicas(current.id);
      }
      await tx.enqueue(this.placedEvent(file, correlationId));
      await tx.enqueue(
        this.fileAudit(file, current, current ? 'file.replaced' : 'file.placed', correlationId),
      );
      return true;
    });
    if (!committed) {
      // Another placement of the same file won the race; ours is unreferenced — remove it.
      await driver.remove(path);
      throw new Conflict(
        `${input.kind} of asset ${input.assetId} was placed concurrently; the other placement stands`,
      );
    }
    return { file, outcome: current ? 'replaced' : 'created' };
  }

  /**
   * A live file's bytes, from its primary copy — for a producer reading an input (internal). The
   * requesting job's channel is checked against the file's (#577): a file of any other channel is
   * answered exactly as a missing one, so a producer can never read another tenant's media. The
   * internal signature authenticates the producer, not its channel — authority over the channel is
   * HSM's to enforce here (ADR-0008).
   */
  async content(
    channelId: string,
    assetId: string,
    kind: FileKind,
    variant?: string,
  ): Promise<{ file: FileEntry; stream: Readable }> {
    const file = await this.store.liveFile(assetId, kind, variant);
    if (!file || file.channelId !== channelId)
      throw new NotFound(`no ${kind} file for asset ${assetId}`);
    const target = await this.requireTarget(file.storage.targetId);
    try {
      const stream = await (await this.drivers(target)).read(file.storage.path);
      return { file, stream };
    } catch (err) {
      throw unreadable(err, kind, assetId);
    }
  }

  /**
   * A live file for a signed media URL (ADR-0012): the browser's read, authorized by MAM when it
   * signed the URL, re-checked against the ledger here on EVERY request. The file must be the live
   * one of `(asset, kind, variant)` IN THE SIGNED CHANNEL — another channel's file is answered as a
   * missing one (#577) — and online and available: a near-line or offline file is a 409 (restore
   * first), never a slow read from tape. `open` streams it whole, or the inclusive range asked for.
   */
  async mediaFile(
    channelId: string,
    assetId: string,
    kind: FileKind,
    variant?: string,
  ): Promise<{ file: FileEntry; open: (range?: ByteRange) => Promise<Readable> }> {
    const file = await this.store.liveFile(assetId, kind, variant);
    if (!file || file.channelId !== channelId) {
      throw new NotFound(`no ${kind} file for asset ${assetId}`);
    }
    if (file.storage.tier !== 'online' || file.storage.status !== 'available') {
      throw new Conflict(
        `the ${kind} file of asset ${assetId} is ${file.storage.tier}/${file.storage.status} — restore it first`,
      );
    }
    const driver = await this.drivers(await this.requireTarget(file.storage.targetId));
    return {
      file,
      open: async (range) => {
        try {
          return await driver.read(file.storage.path, range);
        } catch (err) {
          throw unreadable(err, kind, assetId);
        }
      },
    };
  }

  // --- reads (EP-14.6) ------------------------------------------------------------------------------

  /** Where an asset's files are, with their replicas — `asset:read` on the files group. */
  async location(
    caller: Caller,
    assetId: string,
  ): Promise<{ file: FileEntry; replicas: Replica[] }[]> {
    this.authorizeFiles(caller, 'asset:read');
    const files = await this.store.filesOf(caller.channelId, assetId);
    return Promise.all(
      files.map(async (file) => ({ file, replicas: await this.store.replicasOf(file.id) })),
    );
  }

  /**
   * Where each asked-for rendition is (EP-31: Scheduling's availability check) — a service's
   * signed read, so no caller policy: the answer names each file's channel and the asking service
   * holds it to its own resource's. Read-only; a deleted file is not found.
   */
  async availability(queries: readonly AvailabilityQuery[]): Promise<Availability[]> {
    const answers: Availability[] = [];
    // A few hundred indexed lookups; sequential keeps one request from taking the pool.
    for (const q of queries) {
      const file = await this.store.liveFile(q.assetId, q.kind, q.variant);
      answers.push(
        file
          ? {
              ...q,
              found: true,
              fileId: file.id,
              channelId: file.channelId,
              tier: file.storage.tier,
              status: file.storage.status,
            }
          : { ...q, found: false },
      );
    }
    return answers;
  }

  async operationFor(caller: Caller, id: string): Promise<Operation> {
    this.authorizeFiles(caller, 'asset:read');
    const op = await this.store.operation(id);
    if (!op || op.channelId !== caller.channelId) throw new NotFound(`operation ${id}`);
    return op;
  }

  async operation(id: string): Promise<Operation> {
    const op = await this.store.operation(id);
    if (!op) throw new NotFound(`operation ${id}`);
    return op;
  }

  // --- operations (EP-14.3, EP-14.5) ----------------------------------------------------------------

  /**
   * Queue a copy, move or delete (a service's request, signed). Idempotent by the caller's id: the
   * same id again returns the operation it made. Refused at once what could never run.
   */
  async requestOperation(
    request: OperationRequest,
    requestedBy: string,
    correlationId?: string,
  ): Promise<Operation> {
    if (!(REQUESTABLE_KINDS as readonly string[]).includes(request.kind)) {
      throw new ValidationError(`kind must be one of ${REQUESTABLE_KINDS.join(', ')}`);
    }
    const id = request.id ?? ulid();
    const existing = await this.store.operation(id);
    if (existing) return existing;
    const file = await this.store.file(request.fileId);
    if (!file || file.deletedAt !== undefined) throw new NotFound(`file ${request.fileId}`);
    if (request.kind !== 'delete') {
      if (request.toTargetId === undefined)
        throw new ValidationError(`toTargetId is required for a ${request.kind}`);
      const to = await this.requireTarget(request.toTargetId);
      if (!to.enabled) throw new ValidationError(`target ${to.id} is disabled`);
      if (to.channelId !== undefined && to.channelId !== file.channelId) {
        throw new ValidationError(`target ${to.id} belongs to another channel`);
      }
      if (to.id === file.storage.targetId) {
        throw new ValidationError(`the file is already on target ${to.id}`);
      }
    }
    const at = this.now().toISOString();
    const op: Operation = {
      id,
      channelId: file.channelId,
      kind: request.kind,
      fileId: file.id,
      assetId: file.assetId,
      ...(request.toTargetId !== undefined ? { toTargetId: request.toTargetId } : {}),
      state: 'queued',
      attempts: 0,
      bytesDone: 0,
      bytesTotal: request.kind === 'delete' ? 0 : file.sizeBytes,
      requestedBy,
      ...(correlationId !== undefined ? { correlationId } : {}),
      createdAt: at,
      updatedAt: at,
    };
    const inserted = await this.store.transaction(async (tx) => {
      if (!(await tx.insertOperation(op))) return false;
      await tx.enqueue(this.operationAudit(op, undefined, 'file-operation.queued'));
      return true;
    });
    return inserted ? op : ((await this.store.operation(id)) ?? op);
  }

  /**
   * EP-24.6 ◆ (decided with the product owner 2026-12-10): MAM purged an asset (`asset.deleted`) —
   * delete EVERY live file of it at once. Each file is one `delete` operation, queued (and audited)
   * in ONE transaction with this consumer's durable seen-mark, so a redelivery queues nothing twice;
   * the worker runs them like any delete — the row keeps `deletedAt`, the bytes and replicas are
   * released by the operations it queues (§13a), under lease, retried, dead-lettered. Only the
   * channel the event is from: a file belongs to its asset IN its channel. Files are read before the
   * transaction (AGENTS.md §6); a file placed between the read and the commit is not in the batch —
   * a point for the paired review. Returns how many deletes were queued, or `duplicate`.
   */
  async purgeAsset(msg: Message): Promise<number | 'duplicate'> {
    const shape = envelopeShapeErrors(msg.body);
    if (!shape.valid) throw new ValidationError(`message ${msg.id} is not an envelope`);
    const envelope = msg.body as Envelope<EventPayloads['asset.deleted']>;
    if (envelope.type !== 'asset.deleted') {
      throw new ValidationError(`message ${msg.id} is a ${envelope.type}, not asset.deleted`);
    }
    const check = validatePayload(envelope.type, envelope.payload);
    if (!check.valid) {
      throw new ValidationError(
        `asset.deleted ${msg.id} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const { assetId } = envelope.payload;
    const files = await this.store.filesOf(envelope.channelId, assetId);
    const at = this.now().toISOString();
    const ops: Operation[] = files.map((file) => ({
      id: ulid(),
      channelId: file.channelId,
      kind: 'delete',
      fileId: file.id,
      assetId: file.assetId,
      state: 'queued',
      attempts: 0,
      bytesDone: 0,
      bytesTotal: 0,
      requestedBy: 'mam',
      ...(envelope.correlationId !== undefined ? { correlationId: envelope.correlationId } : {}),
      createdAt: at,
      updatedAt: at,
    }));
    return this.store.transaction(async (tx) => {
      if (!(await tx.markSeen(`purge:${msg.id}`))) return 'duplicate' as const;
      for (const op of ops) {
        if (!(await tx.insertOperation(op))) throw new Error(`operation ${op.id} already exists`);
        await tx.enqueue(this.operationAudit(op, undefined, 'file-operation.queued'));
      }
      await tx.deleteRetention(assetId);
      return ops.length;
    });
  }

  // --- restores (EP-36.1; restore.ts) ---------------------------------------------------------------

  /**
   * `POST /assets/{id}/restore`: bring an asset's files below online back, all of them or the kinds
   * named. `undefined`: they are all online. Asking again while a restore covers them returns it, so
   * a double click or an integration's retry queues nothing twice.
   */
  async requestRestore(
    caller: Caller,
    assetId: string,
    kinds?: readonly FileKind[],
  ): Promise<RestoreRequest | undefined> {
    this.authorizeFiles(caller, 'asset:restore');
    // Another request (or an operation) can change a file between the read and the commit; the
    // commit then writes nothing, and the state is read again.
    for (let attempt = 0; attempt < 5; attempt++) {
      const files = (await this.store.filesOf(caller.channelId, assetId)).filter(
        (f) => kinds === undefined || kinds.includes(f.kind),
      );
      if (files.length === 0) {
        throw new NotFound(
          `no ${kinds === undefined ? '' : `${kinds.join(', ')} `}files for asset ${assetId}`,
        );
      }
      const outcome = await this.startRestore(files, {
        requestedBy: caller.userId,
        actor: { kind: 'user', id: caller.userId },
        ...(caller.correlationId !== undefined ? { correlationId: caller.correlationId } : {}),
      });
      if (outcome !== 'changed') return outcome;
    }
    throw new Conflict(`the files of asset ${assetId} are changing; try again`);
  }

  /**
   * Queue one asset's restore in one transaction: each file `restoring` (compare-and-set), its
   * operation, and the request. A file another request is already restoring joins with THAT
   * operation, so this request ends when every file it named is online, whoever started it.
   */
  private async startRestore(
    files: readonly FileEntry[],
    by: {
      requestedBy: string;
      actor: { kind: 'service' | 'user'; id: string };
      correlationId?: string;
      airsAt?: string;
    },
  ): Promise<RestoreRequest | undefined | 'changed'> {
    const wanted = files.filter((f) => f.storage.tier !== 'online');
    const first = wanted[0];
    if (!first) return undefined;
    // Newest first: the operation bringing a file back NOW is in the newest request that names it.
    // An older one may be there too, its work done and not yet settled; the file has gone down
    // again since, and that request will not bring it back.
    const open = (await this.store.openRestores(first.assetId)).reverse();
    const covering = wanted.every((f) => f.storage.status === 'restoring')
      ? open.find((r) => wanted.every((f) => r.files.some((entry) => entry.fileId === f.id)))
      : undefined;
    if (covering) return covering;

    const entryOf = (f: FileEntry, operationId: string): RestoreFile => ({
      fileId: f.id,
      kind: f.kind,
      ...(f.variant !== undefined ? { variant: f.variant } : {}),
      operationId,
      fromTargetId: f.storage.targetId,
      fromTier: f.storage.tier,
      sizeBytes: f.sizeBytes,
    });
    const startable = wanted.filter((f) => f.storage.status === 'available');
    const joined = wanted
      .filter((f) => f.storage.status === 'restoring')
      .flatMap((f) => {
        const running = open.flatMap((r) => r.files).find((entry) => entry.fileId === f.id);
        return running ? [entryOf(f, running.operationId)] : [];
      });
    if (startable.length === 0 && joined.length === 0) {
      throw new Conflict(
        `asset ${first.assetId} cannot be restored: ${wanted
          .map((f) => `its ${f.kind} is ${f.storage.status}`)
          .join(', ')}`,
      );
    }
    const to = await this.store.defaultTarget(first.channelId, 'online');
    if (!to) throw new Conflict(`no online storage target for channel ${first.channelId}`);

    const now = this.now();
    const at = now.toISOString();
    const started = startable.map((file) => {
      const op: Operation = {
        id: ulid(),
        channelId: file.channelId,
        kind: 'restore',
        fileId: file.id,
        assetId: file.assetId,
        fromTargetId: file.storage.targetId,
        toTargetId: to.id,
        state: 'queued',
        attempts: 0,
        bytesDone: 0,
        bytesTotal: file.sizeBytes,
        requestedBy: by.requestedBy,
        ...(by.correlationId !== undefined ? { correlationId: by.correlationId } : {}),
        createdAt: at,
        updatedAt: at,
      };
      const restoring: FileEntry = {
        ...file,
        storage: { ...file.storage, status: 'restoring' },
        version: file.version + 1,
        updatedAt: at,
      };
      return { file, restoring, op, entry: entryOf(file, op.id) };
    });
    // A joined file's bytes are in the backlog already; it counts here for its target alone.
    const waitedFor = [
      ...started.map((s) => s.entry),
      ...joined.map((entry) => ({ ...entry, sizeBytes: 0 })),
    ];
    const sources = new Map<string, StorageTarget>();
    for (const { fromTargetId } of waitedFor) {
      const target = await this.store.target(fromTargetId);
      if (target) sources.set(fromTargetId, target);
    }
    const etaSeconds = restoreEtaSeconds(waitedFor, sources, await this.store.restoreBacklog());
    const request: RestoreRequest = {
      id: ulid(),
      channelId: first.channelId,
      assetId: first.assetId,
      state: 'restoring',
      files: [...started.map((s) => s.entry), ...joined],
      etaSeconds,
      etaAt: new Date(now.getTime() + etaSeconds * 1000).toISOString(),
      requestedBy: by.requestedBy,
      ...(by.airsAt !== undefined ? { airsAt: by.airsAt } : {}),
      ...(by.correlationId !== undefined ? { correlationId: by.correlationId } : {}),
      version: 1,
      createdAt: at,
      updatedAt: at,
    };
    try {
      await this.store.transaction(async (tx) => {
        for (const { file, restoring, op } of started) {
          if (!(await tx.putFile(restoring, file.version))) throw new ChangedUnderneath();
          await tx.insertOperation(op);
          await tx.enqueue(
            this.fileAudit(restoring, file, 'file.restoring', by.correlationId, by.actor),
          );
          await tx.enqueue(this.operationAudit(op, undefined, 'file-operation.queued'));
        }
        await tx.putRestore(request);
        await tx.enqueue(this.restoreAudit(request, undefined, 'restore.requested', by.actor));
        if (request.airsAt !== undefined && request.etaAt > request.airsAt) {
          await tx.enqueue(this.restoreAlert(request, 'late-for-air', at));
        }
      });
    } catch (err) {
      if (err instanceof ChangedUnderneath) return 'changed';
      throw err;
    }
    return request;
  }

  /**
   * Bring back what airs soon (EP-36.4): each file below online that a schedule airs, once the time
   * left is no more than the channel's near-air hours and the file's own ETA. Soonest first, and each
   * one queued makes the next one's ETA longer, so a reel's worth from a slow target starts earlier.
   *
   * Safe on every replica at once, with no lease: a restore starts by compare-and-set on the file.
   */
  async preRestore(): Promise<{ started: number; late: number; withoutTarget: number }> {
    const tally = { started: 0, late: 0, withoutTarget: 0 };
    const now = this.now();
    const policies = await this.store.tierPolicies();
    const longest = Math.max(DEFAULT_AHEAD_HOURS, ...policies.map((p) => p.aheadHours));
    const due = await this.store.filesToAir({
      now: now.toISOString(),
      until: new Date(now.getTime() + longest * 3_600_000 + PRE_RESTORE_REACH_MS).toISOString(),
      givenUpSince: new Date(now.getTime() - PRE_RESTORE_REST_MS).toISOString(),
      limit: PRE_RESTORE_PAGE,
    });
    if (due.length === 0) return tally;

    // One request per asset, for the soonest of its airings.
    const byAsset = new Map<string, { files: FileEntry[]; airsAt: string }>();
    for (const { file, airsAt } of due) {
      const known = byAsset.get(file.assetId);
      if (known) known.files.push(file);
      else byAsset.set(file.assetId, { files: [file], airsAt });
    }
    const sources = new Map<string, StorageTarget>();
    for (const id of new Set(due.map((d) => d.file.storage.targetId))) {
      const target = await this.store.target(id);
      if (target) sources.set(id, target);
    }
    const backlog = await this.store.restoreBacklog();
    const online = new Map<string, boolean>();
    for (const { files, airsAt } of byAsset.values()) {
      const channelId = files[0]!.channelId;
      const etaSeconds = restoreEtaSeconds(
        files.map((f) => ({ fromTargetId: f.storage.targetId, sizeBytes: f.sizeBytes })),
        sources,
        backlog,
      );
      const startBy =
        Date.parse(airsAt) - nearAirHours(policies, channelId) * 3_600_000 - etaSeconds * 1000;
      if (startBy > now.getTime()) continue;
      if (!online.has(channelId)) {
        const target = await this.store.defaultTarget(channelId, 'online');
        online.set(channelId, target !== undefined);
      }
      if (!online.get(channelId)) {
        tally.withoutTarget++;
        continue;
      }
      const request = await this.startRestore(files, {
        requestedBy: 'hsm',
        actor: SYSTEM,
        airsAt,
      });
      if (request === undefined || request === 'changed') continue; // the next pass looks again
      tally.started++;
      if (request.etaAt > airsAt) tally.late++;
      for (const f of files) {
        const { targetId } = f.storage;
        backlog.set(targetId, (backlog.get(targetId) ?? 0) + f.sizeBytes);
      }
    }
    return tally;
  }

  async restoreFor(caller: Caller, id: string): Promise<RestoreRequest> {
    this.authorizeFiles(caller, 'asset:read');
    const request = await this.store.restore(id);
    if (!request || request.channelId !== caller.channelId) throw new NotFound(`restore ${id}`);
    return request;
  }

  async restores(
    caller: Caller,
    filter: { state?: RestoreState; limit: number },
  ): Promise<RestoreRequest[]> {
    this.authorizeFiles(caller, 'asset:read');
    return this.store.restores({ channelId: caller.channelId, ...filter });
  }

  /** How many restores a replica runs at once — `restore.concurrency`, read fresh. */
  async restoreConcurrency(): Promise<number> {
    const rows = await this.store.settings({ channelId: '' });
    return Number(hsmSettingsAdmin.resolve('restore.concurrency', rows, {}).value);
  }

  /**
   * Close the restores whose operations have all ended, and alert for one that has passed its ETA.
   * A pass, not a step of each operation: two files ending at once would each see the other
   * unfinished. Safe on every replica at once: each close is a compare-and-set.
   */
  async settleRestores(): Promise<{ completed: number; failed: number; overdue: number }> {
    const tally = { completed: 0, failed: 0, overdue: 0 };
    for (const request of await this.store.openRestores()) {
      const ops: (Operation | undefined)[] = [];
      for (const f of request.files) ops.push(await this.store.operation(f.operationId));
      const now = this.now();
      const at = now.toISOString();
      const ended = ops.every((o) => !o || o.state === 'completed' || o.state === 'dead-letter');
      let next: RestoreRequest;
      if (ended) {
        const lost = ops.filter((o) => o?.state !== 'completed');
        next = {
          ...request,
          state: lost.length === 0 ? 'completed' : 'failed',
          ...(lost.length > 0
            ? {
                error: [...new Set(lost.map((o) => o?.error ?? 'its operation is gone'))].join(
                  '; ',
                ),
              }
            : {}),
          version: request.version + 1,
          updatedAt: at,
          completedAt: at,
        };
      } else if (request.overdueAt === undefined && at > request.etaAt) {
        next = { ...request, overdueAt: at, version: request.version + 1, updatedAt: at };
      } else continue;

      const outcome = ended ? (next.state as 'completed' | 'failed') : 'overdue';
      // A purged asset's restore ends with nothing to restore: no one is waiting to be told.
      const purged =
        outcome === 'failed' &&
        (await this.store.filesOf(request.channelId, request.assetId)).length === 0;
      const won = await this.store.transaction(async (tx) => {
        if (!(await tx.putRestore(next, request.version))) return false; // another replica's
        await tx.enqueue(this.restoreAudit(next, request, `restore.${outcome}`));
        if (outcome === 'completed') await tx.enqueue(this.restoredEvent(next));
        else if (!purged) await tx.enqueue(this.restoreAlert(next, outcome, at));
        return true;
      });
      if (won) tally[outcome]++;
    }
    return tally;
  }

  private restoredEvent(r: RestoreRequest): OutboxRecord {
    return this.record('restore.completed', r.channelId, r.correlationId, {
      assetId: r.assetId,
      restoreRequestId: r.id,
      requestedBy: r.requestedBy,
      fileCount: r.files.length,
      sizeBytes: r.files.reduce((sum, f) => sum + f.sizeBytes, 0),
      etaSeconds: r.etaSeconds,
      durationSeconds: Math.max(
        0,
        Math.round((Date.parse(r.completedAt!) - Date.parse(r.createdAt)) / 1000),
      ),
    } satisfies EventPayloads['restore.completed']);
  }

  private restoreAlert(
    r: RestoreRequest,
    outcome: 'failed' | 'overdue' | 'late-for-air',
    at: string,
  ): OutboxRecord {
    const airs = r.airsAt !== undefined ? `. It airs at ${r.airsAt}` : '';
    const message = {
      overdue: `The restore of asset ${r.assetId} was due online by ${r.etaAt} and is not finished${airs}`,
      failed: `The restore of asset ${r.assetId} failed${airs}. The reason: ${r.error}`,
      'late-for-air': `Asset ${r.assetId} is expected online at ${r.etaAt}, after it airs at ${r.airsAt}`,
    };
    const kind = {
      overdue: 'restore-eta-breach',
      failed: 'restore-failed',
      'late-for-air': 'restore-late-for-air',
    };
    return this.record('alert.raised', r.channelId, r.correlationId, {
      alertId: ulid(),
      source: 'hsm',
      kind: kind[outcome],
      severity: outcome === 'late-for-air' ? 'critical' : 'warning',
      subjectRef: { entityType: 'asset', entityId: r.assetId },
      message: message[outcome].slice(0, 1000),
      raisedAt: at,
    } satisfies EventPayloads['alert.raised']);
  }

  private restoreAudit(
    after: RestoreRequest,
    before: RestoreRequest | undefined,
    action: string,
    actor: { kind: 'service' | 'user'; id: string } = SYSTEM,
  ): OutboxRecord {
    return this.record(
      'audit.recorded',
      after.channelId,
      after.correlationId,
      {
        entityType: 'restore',
        entityId: after.id,
        revision: after.version,
        action,
        origin: { service: 'hsm' },
        delta: delta(
          before as unknown as Record<string, unknown> | undefined,
          after as unknown as Record<string, unknown>,
        ),
      } satisfies EventPayloads['audit.recorded'],
      actor,
    );
  }

  /**
   * One worker tick: take back lapsed leases, then lease and run up to `limit` due operations, one
   * after another, of one lane or of both. Returns how many ran.
   */
  async work(holder: string, limit = 1, lane?: WorkLane): Promise<number> {
    const now = this.now();
    for (const lapsed of await this.store.operationsLapsed(now.toISOString())) {
      // A dead worker's lease: the attempt counts, and it goes back to be retried — idempotent.
      await this.finish(lapsed, lapsed.holder, new Error('the worker holding it stopped'));
    }
    let ran = 0;
    for (const due of await this.store.operationsDue(now.toISOString(), limit, lane)) {
      const leased: Operation = {
        ...due,
        state: 'running',
        attempts: due.attempts + 1,
        holder,
        leaseUntil: new Date(now.getTime() + this.leaseMs).toISOString(),
        bytesDone: 0,
        updatedAt: now.toISOString(),
      };
      const { retryAt: _r, error: _e, ...clean } = leased;
      void _r;
      void _e;
      const won = await this.store.transaction((tx) => tx.putOperation(clean, due.state));
      if (!won) continue; // another worker took it
      ran++;
      try {
        await this.execute(clean);
      } catch (err) {
        await this.finish(clean, holder, err);
      }
    }
    return ran;
  }

  private async execute(op: Operation): Promise<void> {
    switch (op.kind) {
      case 'release':
        return this.executeRelease(op);
      case 'delete':
        return this.executeDelete(op);
      case 'copy':
      case 'move':
      case 'restore':
        return this.unlessNothingToDo(op, () => this.executeTransfer(op));
      case 'repair':
        return this.executeRepair(op);
      case 'export':
        return this.unlessNothingToDo(op, () => this.executeExport(op));
      case 'publish':
        return this.unlessNothingToDo(op, () => this.executePublish(op));
    }
  }

  private async unlessNothingToDo(op: Operation, run: () => Promise<void>): Promise<void> {
    try {
      return await run();
    } catch (err) {
      if (!(err instanceof NothingToDo)) throw err;
      return this.complete({ ...op, note: err.message }, async () => undefined);
    }
  }

  /** Remove bytes nothing references. Idempotent: gone already is done. */
  private async executeRelease(op: Operation): Promise<void> {
    const { targetId, path } = op.release!;
    const target = await this.store.target(targetId);
    if (target) await (await this.drivers(target)).remove(path);
    await this.complete(op, async () => undefined);
  }

  /** The row leaves the live set; its bytes and replicas are released by the operations it queues. */
  private async executeDelete(op: Operation): Promise<void> {
    const file = await this.store.file(op.fileId!);
    if (!file || file.deletedAt !== undefined) {
      await this.complete(op, async () => undefined); // deleted already: done
      return;
    }
    const replicas = await this.store.replicasOf(file.id);
    const at = this.now().toISOString();
    const deleted: FileEntry = {
      ...file,
      storage: { ...file.storage, status: 'missing' },
      version: file.version + 1,
      updatedAt: at,
      deletedAt: at,
    };
    await this.complete(op, async (tx) => {
      if (!(await tx.putFile(deleted, file.version)))
        throw new Error('the file changed under the delete; retrying');
      await this.queueRelease(tx, file.channelId, file.storage.targetId, file.storage.path, at);
      for (const r of replicas) await this.queueRelease(tx, r.channelId, r.targetId, r.path, at);
      await tx.deleteReplicas(file.id);
      await tx.enqueue(this.fileAudit(deleted, file, 'file.deleted', op.correlationId));
    });
  }

  /**
   * Copy, move or restore: stream the primary to the destination under a key derived from the
   * operation AND the attempt, hashing as it writes; the digest must be the ledger's, or the SOURCE
   * is corrupt — quarantined, alerted, dead-lettered. Then the ledger: a copy records a replica; a
   * move or a restore points the file at the new place (compare-and-set on the version read before
   * the bytes moved), and the old bytes are released, or for a restore kept as a replica.
   *
   * The attempt is in the key because a worker can outlive its lease: it wakes, cannot commit, and
   * removes what it wrote — which must never be the key the next worker has already committed. What
   * an earlier attempt left is removed first: its lease is over, so it can no longer be referenced.
   */
  private async executeTransfer(op: Operation): Promise<void> {
    const file = await this.store.file(op.fileId!);
    if (!file || file.deletedAt !== undefined)
      throw new OperationRefusal(`file ${op.fileId} is deleted`);
    if (op.kind === 'restore' && file.storage.tier === 'online') {
      // Back already: replaced by a new placement, or moved up by a service's own request.
      throw new NothingToDo('the file is online already');
    }
    const from = await this.requireTarget(file.storage.targetId);
    const to = await this.requireTarget(op.toTargetId!);
    if (op.kind === 'move' && from.id === to.id) {
      throw new NothingToDo(`the file is already on target ${to.id}`);
    }
    await this.stillDue(op, file, to);
    if (!to.enabled) throw new OperationRefusal(`target ${to.id} is disabled`);
    const source = await this.drivers(from);
    const dest = await this.drivers(to);
    const pathOf = (attempt: number): string =>
      op.kind === 'copy'
        ? `${keyFor(file, file.id)}.replica-${op.id}-${attempt}`
        : keyFor(file, `${op.id}-${attempt}`);
    for (let earlier = 1; earlier < op.attempts; earlier++) await dest.remove(pathOf(earlier));
    if (op.kind !== 'copy' && (await this.takeReplica(op, file, to))) return;
    const path = pathOf(op.attempts);

    let stream: Readable;
    try {
      if ((await source.prepare(file.storage.path)) === 'thawing') {
        await this.waitForThaw(op);
        return;
      }
      stream = await source.read(file.storage.path);
    } catch (err) {
      if (err instanceof StorageMissing) {
        await this.quarantine(file, { reason: 'its bytes are missing' }, op.correlationId);
        throw new OperationRefusal('the source bytes are missing');
      }
      throw err;
    }
    const written = await this.withProgress(op, stream, (s) => dest.write(path, s));
    if (written.sha256 !== file.checksum.value || written.sizeBytes !== file.sizeBytes) {
      await dest.remove(path);
      await this.quarantine(
        file,
        {
          reason: `its bytes hash to ${written.sha256}, not the ledger's ${file.checksum.value}`,
          actual: written.sha256,
        },
        op.correlationId,
      );
      throw new OperationRefusal('the source does not match its checksum');
    }

    const at = this.now().toISOString();
    if (op.kind === 'copy') {
      const replica: Replica = {
        fileId: file.id,
        channelId: file.channelId,
        targetId: to.id,
        path,
        tier: to.tier,
        sha256: written.sha256,
        sizeBytes: written.sizeBytes,
        createdAt: at,
      };
      const replicas = await this.store.replicasOf(file.id);
      const previous = replicas.find((r) => r.targetId === to.id);
      const bumped: FileEntry = { ...file, version: file.version + 1, updatedAt: at };
      await this.complete(op, async (tx) => {
        if (!(await tx.putFile(bumped, file.version)))
          throw new Error('the file changed under the copy; retrying');
        if (previous && previous.path !== path) {
          await this.queueRelease(tx, previous.channelId, previous.targetId, previous.path, at);
        }
        await tx.putReplica(replica);
        await tx.enqueue(
          this.record('audit.recorded', file.channelId, op.correlationId, {
            entityType: 'file',
            entityId: file.id,
            revision: bumped.version,
            action: 'file.replicated',
            origin: { service: 'hsm' },
            delta: {
              [`replicas.${to.id}`]: { ...(previous ? { before: previous } : {}), after: replica },
            },
          } satisfies EventPayloads['audit.recorded']),
        );
      });
      return;
    }

    try {
      await this.commitPlace(op, file, to, path);
    } catch (err) {
      // Not referenced, and this attempt's alone: the new bytes go. The source is untouched; a retry
      // starts over.
      await dest.remove(path);
      throw err;
    }
  }

  /**
   * An archive has been asked for the bytes and has not brought them yet (EP-36.2): put the
   * operation down, held by nobody, to be asked again at `retryAt`. The attempt is given back —
   * nothing failed, and this lease wrote nothing, so the next may use its number and its key. Only
   * the first wait is audited; the later ones change nothing but the clock.
   */
  private async waitForThaw(op: Operation): Promise<void> {
    const now = this.now();
    const at = now.toISOString();
    const thawRequestedAt = op.thawRequestedAt ?? at;
    if (now.getTime() - Date.parse(thawRequestedAt) > THAW_LIMIT_MS) {
      throw new OperationRefusal(`the archive has not returned the bytes since ${thawRequestedAt}`);
    }
    const { holder, leaseUntil: _l, ...rest } = op;
    void _l;
    const waiting: Operation = {
      ...rest,
      state: 'waiting',
      attempts: op.attempts - 1,
      thawRequestedAt,
      retryAt: new Date(now.getTime() + THAW_POLL_MS).toISOString(),
      updatedAt: at,
    };
    await this.store.transaction(async (tx) => {
      if (!(await tx.putOperation(waiting, 'running', holder))) return; // the lease was lost
      if (op.thawRequestedAt === undefined) {
        await tx.enqueue(this.operationAudit(waiting, op, 'file-operation.waiting'));
      }
    });
  }

  /**
   * A copy may already be where the file is going: the lower copy a restore kept, or a replica. It
   * is about to become the file, perhaps the only copy, so it is READ and hashed first — its row says
   * what was written then, not what is there now. Intact: the ledger points at it and nothing is
   * written. `false`: there is none, or it is not the file any more, and the bytes are copied.
   *
   * An archived copy is not thawed for this, which would take hours and cost a retrieval: that the
   * object is there with its size is taken, on the hash made as its bytes were sent (ADR-0015 §4).
   */
  private async takeReplica(op: Operation, file: FileEntry, to: StorageTarget): Promise<boolean> {
    const replica = (await this.store.replicasOf(file.id)).find((r) => r.targetId === to.id);
    if (!replica) return false;
    const dest = await this.drivers(to);
    try {
      const stream = await dest.read(replica.path);
      const found = await this.withProgress(op, stream, digestOf);
      if (found.sha256 !== file.checksum.value || found.sizeBytes !== file.sizeBytes) return false;
    } catch (err) {
      if (err instanceof StorageMissing) return false;
      if (!(err instanceof StorageArchived)) throw err;
      if ((await dest.stat(replica.path))?.sizeBytes !== file.sizeBytes) return false;
    }
    await this.commitPlace(op, file, to, replica.path);
    return true;
  }

  /**
   * The ledger points the file at `path` on `to`, in one transaction with what becomes of the place
   * it leaves: released by a move or a repair, kept as a replica by a restore. A replica row already
   * on `to` goes — it is the primary now — with its bytes, unless they are the ones just pointed at;
   * a repair stays on its target and leaves every replica as it was.
   */
  private async commitPlace(
    op: Operation,
    file: FileEntry,
    to: StorageTarget,
    path: string,
  ): Promise<void> {
    // Copying took as long as it took, and the schedule may have changed since.
    await this.stillDue(op, file, to);
    const at = this.now().toISOString();
    const left = file.storage;
    const moved: FileEntry = {
      ...file,
      storage: { targetId: to.id, path, tier: to.tier, status: 'available', since: at },
      version: file.version + 1,
      updatedAt: at,
    };
    // A check of the bytes where they were says nothing of the bytes where they are.
    delete moved.lastVerifiedAt;
    // Read before the transaction; every replica change bumps the file's version, so the
    // compare-and-set below also covers these.
    const replicas = await this.store.replicasOf(file.id);
    await this.complete(op, async (tx) => {
      if (!(await tx.putFile(moved, file.version)))
        throw new Error(`the file changed under the ${op.kind}; retrying`);
      const there = replicas.find((r) => r.targetId === to.id);
      if (there && op.kind !== 'repair') {
        await tx.deleteReplica(file.id, to.id);
        if (there.path !== path) {
          await this.queueRelease(tx, there.channelId, there.targetId, there.path, at);
        }
      }
      if (op.kind === 'restore') {
        // One replica per (file, target): a copy that was beside the primary makes way for it.
        const beside = replicas.find((r) => r.targetId === left.targetId);
        if (beside && beside.targetId !== to.id) {
          await this.queueRelease(tx, beside.channelId, beside.targetId, beside.path, at);
        }
        await tx.putReplica({
          fileId: file.id,
          channelId: file.channelId,
          targetId: left.targetId,
          path: left.path,
          tier: left.tier,
          sha256: file.checksum.value,
          sizeBytes: file.sizeBytes,
          createdAt: at,
        });
      } else await this.queueRelease(tx, file.channelId, left.targetId, left.path, at);
      await tx.enqueue(
        this.record('file.moved', file.channelId, op.correlationId, {
          assetId: file.assetId,
          renditionKind: file.kind,
          fromTier: left.tier,
          toTier: to.tier,
          path,
          fileId: file.id,
          ...(file.variant !== undefined ? { variant: file.variant } : {}),
        } satisfies EventPayloads['file.moved']),
      );
      await tx.enqueue(
        this.fileAudit(
          moved,
          file,
          op.kind === 'restore'
            ? 'file.restored'
            : op.kind === 'repair'
              ? 'file.repaired'
              : 'file.moved',
          op.correlationId,
        ),
      );
    });
  }

  /**
   * Stream through a progress counter that renews the lease; stop if the lease is lost. With `done`,
   * the operation's bytes are all counted already and this is a second look at them.
   */
  private async withProgress<T>(
    op: Operation,
    stream: Readable,
    sink: (s: Readable) => Promise<T>,
    done?: number,
  ): Promise<T> {
    // A counting stage IN the pipeline — a 'data' listener on the source would start it flowing
    // before the sink is attached, and those bytes would be lost.
    let bytes = 0;
    let lastReport = Date.now();
    let lost = false;
    const counter = new Transform({
      transform: (chunk: Buffer, _enc, next) => {
        bytes += chunk.length;
        if (Date.now() - lastReport >= 1_000) {
          lastReport = Date.now();
          const leaseUntil = new Date(this.now().getTime() + this.leaseMs).toISOString();
          void this.store.progress(op.id, op.holder!, done ?? bytes, leaseUntil).then((held) => {
            if (!held && !lost) {
              lost = true;
              counter.destroy(new Error('the lease was lost to another worker'));
            }
          });
        }
        next(null, chunk);
      },
    });
    // A source error destroys the counter, which fails the sink's write — and so the attempt.
    pipeline(stream, counter, () => undefined);
    return sink(counter);
  }

  /** The terminal commit of a leased operation: `also` and the state change in ONE transaction. */
  private async complete(op: Operation, also: (tx: HsmTx) => Promise<void>): Promise<void> {
    const at = this.now().toISOString();
    const done: Operation = {
      ...op,
      state: 'completed',
      bytesDone: op.bytesTotal ?? op.bytesDone,
      updatedAt: at,
      completedAt: at,
    };
    const { holder: _h, leaseUntil: _l, ...clean } = done;
    void _h;
    void _l;
    await this.store.transaction(async (tx) => {
      if (!(await tx.putOperation(clean, 'running', op.holder))) {
        throw new Error('the lease was lost before the operation could commit');
      }
      await also(tx);
      await tx.enqueue(this.operationAudit(clean, op, 'file-operation.completed'));
    });
  }

  /** A failed attempt: retried with backoff, or dead-lettered — a refusal at once. */
  private async finish(op: Operation, holder: string | undefined, err: unknown): Promise<void> {
    const refusal = err instanceof OperationRefusal;
    const deadLetter = refusal || op.attempts >= MAX_ATTEMPTS;
    const at = this.now();
    const next: Operation = {
      ...op,
      state: deadLetter ? 'dead-letter' : 'failed',
      error: (err as Error).message,
      updatedAt: at.toISOString(),
      ...(deadLetter
        ? {}
        : { retryAt: new Date(at.getTime() + backoffMs(op.attempts)).toISOString() }),
    };
    const { holder: _h, leaseUntil: _l, ...clean } = next;
    void _h;
    void _l;
    // A restore given up leaves the file where it was, and saying so: `restoring` for ever would
    // refuse every later request.
    const file =
      deadLetter && op.kind === 'restore' ? await this.store.file(op.fileId!) : undefined;
    const stayed: FileEntry | undefined =
      file && file.deletedAt === undefined && file.storage.status === 'restoring'
        ? {
            ...file,
            storage: { ...file.storage, status: 'available' },
            version: file.version + 1,
            updatedAt: at.toISOString(),
          }
        : undefined;
    await this.store.transaction(async (tx) => {
      if (!(await tx.putOperation(clean, 'running', holder))) return; // someone else settled it
      if (file && stayed) {
        // Changed since the read: nothing is written, the lease lapses, and this runs again.
        if (!(await tx.putFile(stayed, file.version)))
          throw new Error(`file ${file.id} changed as its restore was given up`);
        await tx.enqueue(this.fileAudit(stayed, file, 'file.restore-failed', op.correlationId));
      }
      if (deadLetter && op.kind === 'repair') {
        await tx.enqueue(
          this.record('alert.raised', op.channelId, op.correlationId, {
            alertId: ulid(),
            source: 'hsm',
            kind: 'repair-failed',
            severity: 'critical',
            subjectRef: { entityType: 'file', entityId: op.fileId! },
            message:
              `A quarantined file of asset ${op.assetId} could not be repaired: ${clean.error}`.slice(
                0,
                1000,
              ),
            raisedAt: at.toISOString(),
          } satisfies EventPayloads['alert.raised']),
        );
      }
      await tx.enqueue(
        this.operationAudit(
          clean,
          op,
          deadLetter ? 'file-operation.dead-lettered' : 'file-operation.failed',
        ),
      );
    });
  }

  /**
   * The primary is not what the ledger says: quarantine the file and raise the alert. With a replica
   * the next repair pass (`queueRepairs`) tries to bring it back. `false`: the file has changed since
   * it was read, and nothing was written.
   */
  private async quarantine(
    file: FileEntry,
    found: { reason: string; actual?: string },
    correlationId?: string,
  ): Promise<boolean> {
    const at = this.now().toISOString();
    const others = (await this.store.replicasOf(file.id)).length;
    const outlook =
      others > 0
        ? `It will be repaired from one of its other copies (${others})`
        : 'There is no other copy: it has to be ingested or transcoded again';
    const quarantined: FileEntry = {
      ...file,
      storage: { ...file.storage, status: 'quarantined' },
      version: file.version + 1,
      updatedAt: at,
    };
    return this.store.transaction(async (tx) => {
      if (!(await tx.putFile(quarantined, file.version))) return false;
      await tx.enqueue(this.fileAudit(quarantined, file, 'file.quarantined', correlationId));
      await tx.enqueue(this.mismatchEvent({ file }, found.actual, correlationId));
      await tx.enqueue(
        this.record('alert.raised', file.channelId, correlationId, {
          alertId: ulid(),
          source: 'hsm',
          kind: 'checksum-mismatch',
          severity: 'critical',
          subjectRef: { entityType: 'file', entityId: file.id },
          message:
            `The ${file.kind} file of asset ${file.assetId} is quarantined: ${found.reason}. ${outlook}`.slice(
              0,
              1000,
            ),
          raisedAt: at,
        } satisfies EventPayloads['alert.raised']),
      );
      return true;
    });
  }

  // --- integrity (EP-36.5; sweep.ts) ----------------------------------------------------------------

  /**
   * One step of an integrity sweep: the stored copy whose last check is the oldest, read back and
   * compared with the ledger, if it was due when the sweep last started. Nothing is kept between
   * steps but the checks themselves, so a sweep goes on where it was after a restart, on any replica.
   *
   * What does not match is read a second time before it is believed: quarantine takes a master off
   * the air, and a faulty read is not a faulty file.
   */
  async sweepNext(holder: string): Promise<SweepStep> {
    const rows = await this.store.settings({ channelId: '' });
    const setting = (key: string) => hsmSettingsAdmin.resolve(key, rows, {}).value;
    const everyDays = Number(setting('sweep.everyDays'));
    if (everyDays === 0) return { outcome: 'off', bytes: 0 };
    const started = lastFiring(String(setting('sweep.cron')), this.now());
    if (!started) return { outcome: 'idle', bytes: 0 };
    const renew = (): Promise<boolean> => {
      const now = this.now();
      return this.store.takeLease(
        'sweep',
        holder,
        now.toISOString(),
        new Date(now.getTime() + SWEEP_LEASE_MS).toISOString(),
      );
    };
    if (!(await renew())) return { outcome: 'busy', bytes: 0 };
    for (const [id, until] of this.downUntil) {
      if (until <= this.now().getTime()) this.downUntil.delete(id);
    }
    const copy = await this.store.copyToCheck(
      new Date(started.getTime() - everyDays * DAY_MS).toISOString(),
      [...this.downUntil.keys()],
    );
    if (!copy) return { outcome: 'idle', bytes: 0 };

    const before = this.pace.bytes;
    const pacing = {
      pace: this.pace,
      bytesPerSec: Number(setting('sweep.throughputMBps')) * 1_000_000,
      renew,
    };
    try {
      const { outcome, reason } = await this.checkCopy(copy, pacing, everyDays);
      return {
        outcome,
        copy,
        bytes: this.pace.bytes - before,
        ...(reason !== undefined ? { reason } : {}),
      };
    } catch (err) {
      if (!(err instanceof SweepLeaseLost)) throw err;
      return { outcome: 'busy', copy, bytes: this.pace.bytes - before };
    }
  }

  private async checkCopy(
    copy: StoredCopy,
    pacing: Parameters<typeof readCopy>[3],
    everyDays: number,
  ): Promise<{ outcome: SweepOutcome; reason?: string }> {
    const { file, replica } = copy;
    const { targetId, path } = replica ?? file.storage;
    const down = (reason: string): { outcome: SweepOutcome; reason: string } => {
      this.downUntil.set(targetId, this.now().getTime() + TARGET_DOWN_REST_MS);
      return { outcome: 'target-down', reason };
    };
    let driver: StorageDriver;
    try {
      driver = await this.drivers(await this.requireTarget(targetId));
    } catch (err) {
      return down((err as Error).message); // its credentials, say: the other targets go on
    }
    const expected = { sha256: file.checksum.value, sizeBytes: file.sizeBytes };
    let reading = await readCopy(driver, path, expected, pacing);
    const reason = 'reason' in reading ? reading.reason : undefined;
    if (reading.is === 'corrupt') reading = await readCopy(driver, path, expected, pacing);

    if (reading.is === 'unreadable') {
      // Is it this copy, or everything there? A target that is down says nothing about its files.
      const reachable = await driver.probe().then(
        () => true,
        () => false,
      );
      if (!reachable) return down(reading.reason);
      return (await this.unreadableCopy(copy, reading.reason, everyDays))
        ? { outcome: 'unreadable', reason: reading.reason }
        : { outcome: 'changed' };
    }
    if (reading.is === 'corrupt') {
      const acted = replica
        ? await this.dropReplica(file.id, replica, reading)
        : await this.quarantineIfStillThere(file, path, reading);
      return acted ? { outcome: 'corrupt', reason: reading.reason } : { outcome: 'changed' };
    }

    const at = this.now().toISOString();
    const verified = reading.is === 'intact';
    const marked = await this.store.transaction(async (tx) => {
      const still = await tx.markChecked({
        fileId: file.id,
        ...(replica ? { replicaOn: targetId } : {}),
        path,
        at,
        verified,
      });
      if (still && verified) {
        await tx.enqueue(
          this.record('checksum.verified', file.channelId, undefined, {
            ...copyFacts(copy),
            checksum: file.checksum,
            verifiedAt: at,
          } satisfies EventPayloads['checksum.verified']),
        );
      }
      return still;
    });
    if (!marked) return { outcome: 'changed' };
    // Wrong once and right the second time: the file is fine, and something between is not.
    return { outcome: verified ? 'verified' : 'archived', ...(reason ? { reason } : {}) };
  }

  /** The bytes may have been missing or different because the file has moved on since. */
  private async quarantineIfStillThere(
    read: FileEntry,
    path: string,
    found: { reason: string; actual?: string },
  ): Promise<boolean> {
    const file = await this.store.file(read.id);
    if (!file || file.deletedAt !== undefined) return false;
    if (file.storage.path !== path || file.checksum.value !== read.checksum.value) return false;
    if (file.storage.status !== 'available') return false; // being restored: that read decides
    return this.quarantine(file, found);
  }

  /**
   * A replica that does not match is no copy at all: its row goes, its bytes are released, and where
   * the file itself is good and the target takes writes, a new one is queued.
   */
  private async dropReplica(
    fileId: string,
    replica: Replica,
    found: { reason: string; actual?: string },
  ): Promise<boolean> {
    // The file first: every change of a replica bumps its version, so the compare-and-set below
    // covers the replica read after it.
    const file = await this.store.file(fileId);
    if (!file || file.deletedAt !== undefined) return false;
    const now = (await this.store.replicasOf(fileId)).find((r) => r.targetId === replica.targetId);
    if (now?.path !== replica.path) return false;
    const target = await this.requireTarget(replica.targetId);
    const again = file.storage.status === 'available' && target.enabled;
    const at = this.now().toISOString();
    const bumped: FileEntry = { ...file, version: file.version + 1, updatedAt: at };
    const op: Operation = {
      id: ulid(),
      channelId: file.channelId,
      kind: 'copy',
      fileId,
      assetId: file.assetId,
      toTargetId: target.id,
      state: 'queued',
      attempts: 0,
      bytesDone: 0,
      bytesTotal: file.sizeBytes,
      requestedBy: 'hsm',
      reason: `the copy there was corrupt: ${found.reason}`,
      createdAt: at,
      updatedAt: at,
    };
    return this.store.transaction(async (tx) => {
      if (!(await tx.putFile(bumped, file.version))) return false;
      await tx.deleteReplica(fileId, replica.targetId);
      await this.queueRelease(tx, replica.channelId, replica.targetId, replica.path, at);
      if (again) {
        await tx.insertOperation(op);
        await tx.enqueue(this.operationAudit(op, undefined, 'file-operation.queued'));
      }
      await tx.enqueue(
        this.record('audit.recorded', file.channelId, undefined, {
          entityType: 'file',
          entityId: fileId,
          revision: bumped.version,
          action: 'file.replica-dropped',
          origin: { service: 'hsm' },
          delta: { [`replicas.${replica.targetId}`]: { before: replica } },
        } satisfies EventPayloads['audit.recorded']),
      );
      await tx.enqueue(this.mismatchEvent({ file, replica }, found.actual));
      await tx.enqueue(
        this.record('alert.raised', file.channelId, undefined, {
          alertId: ulid(),
          source: 'hsm',
          kind: 'checksum-mismatch',
          severity: 'warning',
          subjectRef: { entityType: 'file', entityId: fileId },
          message:
            `A copy of the ${file.kind} file of asset ${file.assetId}, on storage target "${target.name}", is corrupt: ${found.reason}. ${
              again ? 'It is being made again' : 'It was removed and is not made again'
            }`.slice(0, 1000),
          raisedAt: at,
        } satisfies EventPayloads['alert.raised']),
      );
      return true;
    });
  }

  /**
   * One copy cannot be read, on a target that answers. That is no proof the bytes are wrong, so the
   * file stays as it is; someone is told, and it is tried again in a day.
   */
  private async unreadableCopy(
    copy: StoredCopy,
    reason: string,
    everyDays: number,
  ): Promise<boolean> {
    const { file, replica } = copy;
    const { targetId, path } = replica ?? file.storage;
    const now = this.now();
    return this.store.transaction(async (tx) => {
      const still = await tx.markChecked({
        fileId: file.id,
        ...(replica ? { replicaOn: targetId } : {}),
        path,
        at: new Date(now.getTime() - (everyDays - 1) * DAY_MS).toISOString(),
        verified: false,
      });
      if (!still) return false;
      await tx.enqueue(
        this.record('alert.raised', file.channelId, undefined, {
          alertId: ulid(),
          source: 'hsm',
          kind: 'copy-unreadable',
          severity: 'warning',
          subjectRef: { entityType: 'file', entityId: file.id },
          message:
            `The integrity sweep cannot read ${replica ? 'a copy of ' : ''}the ${file.kind} file of asset ${file.assetId}: ${reason}`.slice(
              0,
              1000,
            ),
          raisedAt: now.toISOString(),
        } satisfies EventPayloads['alert.raised']),
      );
      return true;
    });
  }

  /**
   * A `repair` for every quarantined file with a replica to repair it from, whoever quarantined it:
   * a sweep, or a move that found its source corrupt. One given up is tried again after a day.
   */
  async queueRepairs(holder: string): Promise<number> {
    const now = this.now();
    const at = now.toISOString();
    // One replica at a time, or each would queue its own. A second repair would do no harm: it finds
    // the file available and does nothing.
    if (
      !(await this.store.takeLease(
        'repairs',
        holder,
        at,
        new Date(now.getTime() + SWEEP_LEASE_MS).toISOString(),
      ))
    ) {
      return 0;
    }
    const files = await this.store.repairable(
      new Date(now.getTime() - GIVEN_UP_REST_MS).toISOString(),
      REPAIRS_AT_ONCE,
    );
    for (const file of files) {
      const op: Operation = {
        id: ulid(),
        channelId: file.channelId,
        kind: 'repair',
        fileId: file.id,
        assetId: file.assetId,
        toTargetId: file.storage.targetId,
        state: 'queued',
        attempts: 0,
        bytesDone: 0,
        bytesTotal: file.sizeBytes,
        requestedBy: 'hsm',
        reason: 'the file is quarantined and has another copy',
        createdAt: at,
        updatedAt: at,
      };
      await this.store.transaction(async (tx) => {
        await tx.insertOperation(op);
        await tx.enqueue(this.operationAudit(op, undefined, 'file-operation.queued'));
      });
    }
    return files.length;
  }

  /**
   * Write a quarantined file's bytes again, to a new key on its own target, from the first replica
   * that still hashes to the ledger's checksum. The corrupt bytes are released in the same commit.
   * An archived replica is thawed, and tried last. One that cannot be read now is passed over for the
   * next, and the operation is retried only when no other would do.
   */
  private async executeRepair(op: Operation): Promise<void> {
    const file = await this.store.file(op.fileId!);
    if (!file || file.deletedAt !== undefined || file.storage.status !== 'quarantined') {
      return this.complete(
        { ...op, note: 'the file is not quarantined any more' },
        async () => undefined,
      );
    }
    const to = await this.requireTarget(file.storage.targetId);
    if (!to.enabled) throw new OperationRefusal(`target ${to.id} is disabled`);
    const dest = await this.drivers(to);
    const pathOf = (attempt: number): string => keyFor(file, `${op.id}-${attempt}`);
    for (let earlier = 1; earlier < op.attempts; earlier++) await dest.remove(pathOf(earlier));
    const path = pathOf(op.attempts);
    const replicas = [...(await this.store.replicasOf(file.id))].sort(
      (a, b) => depthOf(a.tier) - depthOf(b.tier),
    );
    let unread: unknown;
    for (const replica of replicas) {
      let stream: Readable;
      try {
        const source = await this.drivers(await this.requireTarget(replica.targetId));
        if ((await source.prepare(replica.path)) === 'thawing') return await this.waitForThaw(op);
        stream = await source.read(replica.path);
      } catch (err) {
        if (!(err instanceof StorageMissing)) unread = err;
        continue;
      }
      const written = await this.withProgress(op, stream, (s) => dest.write(path, s));
      if (written.sha256 !== file.checksum.value || written.sizeBytes !== file.sizeBytes) {
        await dest.remove(path); // this one is corrupt too; the sweep will say so
        continue;
      }
      try {
        await this.commitPlace(op, file, to, path);
      } catch (err) {
        await dest.remove(path);
        throw err;
      }
      return;
    }
    if (unread !== undefined) throw unread;
    throw new OperationRefusal('none of its other copies matches the checksum');
  }

  private mismatchEvent(
    copy: StoredCopy,
    actual: string | undefined,
    correlationId?: string,
  ): OutboxRecord {
    return this.record('checksum.mismatch', copy.file.channelId, correlationId, {
      ...copyFacts(copy),
      expected: copy.file.checksum,
      ...(actual !== undefined ? { actual: { algorithm: 'sha256', value: actual } } : {}),
    } satisfies EventPayloads['checksum.mismatch']);
  }

  private async queueRelease(
    tx: HsmTx,
    channelId: string,
    targetId: string,
    path: string,
    at: string,
  ): Promise<void> {
    const op: Operation = {
      id: ulid(),
      channelId,
      kind: 'release',
      release: { targetId, path },
      state: 'queued',
      attempts: 0,
      bytesDone: 0,
      requestedBy: 'hsm',
      createdAt: at,
      updatedAt: at,
    };
    await tx.insertOperation(op);
  }

  // --- tier policies (EP-36.3; tiering.ts) ----------------------------------------------------------

  async tierPolicies(caller: Caller): Promise<TierPolicy[]> {
    this.authorizeAdmin(caller, caller.channelId);
    return this.store.tierPolicies(caller.channelId);
  }

  async tierPolicy(caller: Caller, id: string): Promise<TierPolicy> {
    this.authorizeAdmin(caller, caller.channelId);
    const policy = await this.store.tierPolicy(id);
    if (!policy || policy.channelId !== caller.channelId) throw new NotFound(`tier policy ${id}`);
    return policy;
  }

  async createTierPolicy(caller: Caller, input: TierPolicyInput): Promise<TierPolicy> {
    this.authorizeAdmin(caller, caller.channelId);
    const at = this.now().toISOString();
    const policy: TierPolicy = {
      id: ulid(),
      channelId: caller.channelId,
      ...input,
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    };
    await this.writeTierPolicy(caller, policy, undefined);
    return policy;
  }

  async updateTierPolicy(
    caller: Caller,
    id: string,
    version: number,
    input: TierPolicyInput,
  ): Promise<TierPolicy> {
    const current = await this.tierPolicy(caller, id);
    const next: TierPolicy = {
      ...current,
      ...input,
      version: version + 1,
      updatedAt: this.now().toISOString(),
    };
    await this.writeTierPolicy(caller, next, current, version);
    return next;
  }

  private async writeTierPolicy(
    caller: Caller,
    policy: TierPolicy,
    before: TierPolicy | undefined,
    ifVersion?: number,
  ): Promise<void> {
    // Refused at the write: a policy with nowhere to send files would sit there looking enabled.
    if (policy.enabled && !(await this.store.defaultTarget(policy.channelId, policy.toTier))) {
      throw new ValidationError(
        `toTier ${policy.toTier} has no default storage target for this channel to receive the files`,
      );
    }
    await this.store.transaction(async (tx) => {
      if (!(await tx.putTierPolicy(policy, ifVersion))) {
        throw new Conflict(`tier policy ${policy.id} is not at version ${ifVersion}; reload it`);
      }
      await tx.enqueue(
        this.record(
          'audit.recorded',
          policy.channelId,
          caller.correlationId,
          {
            entityType: 'tier-policy',
            entityId: policy.id,
            revision: policy.version,
            action: before ? 'tier-policy.updated' : 'tier-policy.created',
            origin: { service: 'hsm' },
            delta: delta(
              before as unknown as Record<string, unknown> | undefined,
              policy as unknown as Record<string, unknown>,
            ),
          } satisfies EventPayloads['audit.recorded'],
          { kind: 'user', id: caller.userId },
        ),
      );
    });
  }

  /**
   * What MAM and Scheduling say of an asset's use (usage-consumer.ts), into HSM's read model with
   * the consumer's durable mark, in one transaction. A schedule's airings replace what was known of
   * it, by version; a retention field, by the moment it was said: messages may arrive out of order.
   */
  async recordUse(msg: Message): Promise<'applied' | 'duplicate' | 'ignored'> {
    if (!envelopeShapeErrors(msg.body).valid) {
      throw new ValidationError(`message ${msg.id} is not an envelope`);
    }
    const envelope = msg.body as Envelope;
    const check = validatePayload(envelope.type, envelope.payload);
    if (!check.valid) {
      throw new ValidationError(
        `${envelope.type} ${msg.id} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const { channelId, occurredAt: at } = envelope;
    let apply: (tx: HsmTx) => Promise<void>;
    switch (envelope.type) {
      case 'asset.approved': {
        const p = envelope.payload as unknown as EventPayloads['asset.approved'];
        apply = (tx) =>
          tx.putRetention({
            assetId: p.assetId,
            channelId,
            at,
            keepDuration: { value: p.keepDuration },
            allowedBroadcastCount: { value: p.allowedBroadcastCount },
          });
        break;
      }
      case 'asset.updated': {
        const p = envelope.payload as unknown as EventPayloads['asset.updated'];
        const allowed = p.allowedBroadcastCount;
        if (allowed === undefined) return 'ignored';
        apply = (tx) =>
          tx.putRetention({
            assetId: p.assetId,
            channelId,
            at,
            allowedBroadcastCount: { value: allowed ?? undefined },
          });
        break;
      }
      case 'schedule.updated': {
        const p = envelope.payload as unknown as EventPayloads['schedule.updated'];
        // An event from before EP-36.3 names only its programmes: less, and still true.
        const airings: Airing[] = (p.media ?? p.items ?? []).flatMap((i) =>
          i.mediaId !== undefined
            ? [
                {
                  assetId: i.mediaId,
                  start: i.start,
                  end: i.end,
                  ...('renditionKind' in i && i.renditionKind !== undefined
                    ? { rendition: i.renditionKind }
                    : {}),
                },
              ]
            : [],
        );
        apply = (tx) =>
          tx.putAirings({ id: p.scheduleId, channelId, version: p.version ?? 0 }, airings);
        break;
      }
      default:
        throw new ValidationError(`message ${msg.id} is a ${envelope.type}, which says no use`);
    }
    return this.store.transaction(async (tx) => {
      if (!(await tx.markSeen(`usage:${msg.id}`))) return 'duplicate' as const;
      await apply(tx);
      return 'applied' as const;
    });
  }

  /**
   * One planning pass: every enabled policy's channel, its files above the policy's tier, and a
   * `move` queued for each that a rule sends down. One replica plans at a time; `busy`: another is.
   *
   * At most 100 unfinished planned moves per channel, so a first policy on a full archive drains
   * steadily behind the deletes and copies others ask for, instead of queueing for a week.
   */
  async planTiering(
    holder: string,
    leaseMs = 10 * 60_000,
  ): Promise<{ planned: number; withoutTarget: number } | 'busy'> {
    const lease = (): Promise<boolean> => {
      const now = this.now();
      return this.store.takeLease(
        'tiering',
        holder,
        now.toISOString(),
        new Date(now.getTime() + leaseMs).toISOString(),
      );
    };
    if (!(await lease())) return 'busy';
    const tally = { planned: 0, withoutTarget: 0 };
    const byChannel = new Map<string, TierPolicy[]>();
    for (const p of await this.store.tierPolicies()) {
      if (p.enabled) byChannel.set(p.channelId, [...(byChannel.get(p.channelId) ?? []), p]);
    }
    for (const [channelId, policies] of byChannel) {
      const usable: TierPolicy[] = [];
      const targets = new Map<Tier, StorageTarget>();
      for (const p of policies) {
        const target = await this.store.defaultTarget(channelId, p.toTier);
        if (target) {
          targets.set(p.toTier, target);
          usable.push(p);
        } else tally.withoutTarget++;
      }
      if (usable.length === 0) continue;
      let room = PLANNED_AT_ONCE - (await this.store.plannedMoves(channelId));
      const kinds = [...new Set(usable.flatMap((p) => p.kinds))];
      const tiers: Tier[] = usable.some((p) => p.toTier === 'offline')
        ? ['online', 'near-line']
        : ['online'];
      let after: string | undefined;
      while (room > 0) {
        const now = this.now();
        const page = await this.store.tierCandidates({
          channelId,
          kinds,
          tiers,
          ...(after !== undefined ? { after } : {}),
          givenUpSince: new Date(now.getTime() - GIVEN_UP_REST_MS).toISOString(),
          limit: CANDIDATES_PAGE,
        });
        const last = page.at(-1);
        if (!last) break;
        after = last.id;
        const use = await this.useOf(channelId, [...new Set(page.map((f) => f.assetId))]);
        for (const file of page) {
          if (room === 0) break;
          const decision = tierDecision(file, usable, use(file.assetId), now);
          if (!decision) continue;
          await this.queuePlannedMove(file, decision.policy, targets.get(decision.toTier)!, {
            reason: decision.reason,
            at: now.toISOString(),
          });
          tally.planned++;
          room--;
        }
        if (!(await lease())) return tally; // another replica took over; it goes on from here
      }
    }
    return tally;
  }

  /** What is known of these assets' use, by asset. */
  private async useOf(channelId: string, assetIds: readonly string[]) {
    const [airings, retention] = await Promise.all([
      this.store.airingsOf(channelId, assetIds),
      this.store.retentionOf(assetIds),
    ]);
    const aired = new Map<string, Airing[]>();
    for (const a of airings) {
      const known = aired.get(a.assetId);
      if (known) known.push(a);
      else aired.set(a.assetId, [a]);
    }
    const kept = new Map(retention.map((r) => [r.assetId, r]));
    return (assetId: string) => {
      const r = kept.get(assetId);
      return { airings: aired.get(assetId) ?? [], ...(r !== undefined ? { retention: r } : {}) };
    };
  }

  private async queuePlannedMove(
    file: FileEntry,
    policy: TierPolicy,
    to: StorageTarget,
    why: { reason: string; at: string },
  ): Promise<void> {
    const op: Operation = {
      id: ulid(),
      channelId: file.channelId,
      kind: 'move',
      fileId: file.id,
      assetId: file.assetId,
      toTargetId: to.id,
      state: 'queued',
      attempts: 0,
      bytesDone: 0,
      bytesTotal: file.sizeBytes,
      requestedBy: 'hsm',
      policyId: policy.id,
      reason: `${policy.name}: ${why.reason}`,
      createdAt: why.at,
      updatedAt: why.at,
    };
    await this.store.transaction(async (tx) => {
      await tx.insertOperation(op);
      await tx.enqueue(this.operationAudit(op, undefined, 'file-operation.queued'));
    });
  }

  /**
   * A planned move is only as good as the plan: between queueing it and removing the online bytes a
   * schedule can put the media on air, or an operator can turn the policy off. Ask the same question
   * again, of the policies and the use as they are now. Other operations pass.
   */
  private async stillDue(op: Operation, file: FileEntry, to: StorageTarget): Promise<void> {
    if (op.policyId === undefined) return;
    const policies = await this.store.tierPolicies(file.channelId);
    const use = (await this.useOf(file.channelId, [file.assetId]))(file.assetId);
    const decision = tierDecision(file, policies, use, this.now());
    if (!decision || depthOf(decision.toTier) < depthOf(to.tier)) {
      throw new NothingToDo('no tier policy sends this file down any more');
    }
  }

  // --- storage targets (EP-14.2) --------------------------------------------------------------------

  async targets(caller: Caller): Promise<StorageTarget[]> {
    this.authorizeAdmin(caller, caller.channelId);
    return this.store.targets(caller.channelId);
  }

  async target(caller: Caller, id: string): Promise<StorageTarget> {
    this.authorizeAdmin(caller, caller.channelId);
    const t = await this.store.target(id);
    if (!t || (t.channelId !== undefined && t.channelId !== caller.channelId))
      throw new NotFound(`storage target ${id}`);
    return t;
  }

  /** A channel's target, or — with an unscoped `storage:admin` — a platform-wide one. */
  async createTarget(
    caller: Caller,
    input: StorageTargetInput,
    platformWide: boolean,
  ): Promise<StorageTarget> {
    const channelId = platformWide ? undefined : caller.channelId;
    this.authorizeAdmin(caller, channelId);
    const at = this.now().toISOString();
    const target: StorageTarget = {
      id: ulid(),
      ...(channelId !== undefined ? { channelId } : {}),
      ...input,
      version: 1,
      createdBy: caller.userId,
      createdAt: at,
      updatedAt: at,
    };
    await this.writeTarget(caller, target, undefined);
    return target;
  }

  async updateTarget(
    caller: Caller,
    id: string,
    version: number,
    input: StorageTargetInput,
  ): Promise<StorageTarget> {
    const current = await this.store.target(id);
    if (!current || (current.channelId !== undefined && current.channelId !== caller.channelId)) {
      throw new NotFound(`storage target ${id}`);
    }
    this.authorizeAdmin(caller, current.channelId);
    if (input.kind !== current.kind)
      throw new ValidationError('kind cannot change: make a new target and move the files');
    if (input.tier !== current.tier)
      throw new ValidationError('tier cannot change: make a new target and move the files');
    // Fields the new version may leave out: what it does not say is gone, not kept.
    const { root: _r, s3: _s, credentialRef: _c, restore: _q, ...kept } = current;
    void _r;
    void _s;
    void _c;
    void _q;
    const next: StorageTarget = {
      ...kept,
      ...input,
      version: version + 1,
      updatedAt: this.now().toISOString(),
    };
    await this.writeTarget(caller, next, current, version);
    return next;
  }

  /**
   * The platform's first online target, from the deployment's config — once. A deployment with no
   * target cannot place anything, so `main.ts` makes one from `ATLAS_HSM_BOOTSTRAP_ROOT`; after that
   * it is data like any other, and an edit is not undone on restart.
   */
  async bootstrapTarget(root: string): Promise<StorageTarget | undefined> {
    const existing = (await this.store.targets(undefined)).find((t) => t.channelId === undefined);
    if (existing) return undefined;
    const at = this.now().toISOString();
    const target: StorageTarget = {
      id: ulid(),
      name: 'online',
      tier: 'online',
      kind: 'fs',
      root,
      isDefault: true,
      enabled: true,
      version: 1,
      createdBy: 'hsm',
      createdAt: at,
      updatedAt: at,
    };
    await this.store.transaction(async (tx) => {
      if (!(await tx.putTarget(target))) return;
      await tx.enqueue(this.targetAudit(undefined, target, undefined, 'storage-target.created'));
    });
    return target;
  }

  private async writeTarget(
    caller: Caller,
    target: StorageTarget,
    before: StorageTarget | undefined,
    ifVersion?: number,
  ): Promise<void> {
    if (target.enabled && target.kind === 'fs') {
      // A target that cannot be written is refused, not saved to fail every placement later.
      try {
        await (await this.drivers(target)).probe();
      } catch (err) {
        throw new ValidationError(`root is not writable by HSM: ${(err as Error).message}`);
      }
    }
    const others =
      target.isDefault && target.enabled
        ? (await this.store.targets(target.channelId)).filter(
            (t) =>
              t.id !== target.id &&
              t.isDefault &&
              t.tier === target.tier &&
              t.channelId === target.channelId,
          )
        : [];
    await this.store.transaction(async (tx) => {
      // The previous default of this (scope, tier) yields — one place new files go.
      for (const other of others) {
        const demoted = {
          ...other,
          isDefault: false,
          version: other.version + 1,
          updatedAt: target.updatedAt,
        };
        if (!(await tx.putTarget(demoted, other.version)))
          throw new Conflict(`storage target ${other.id} changed; retry`);
        await tx.enqueue(this.targetAudit(caller, demoted, other, 'storage-target.updated'));
      }
      if (!(await tx.putTarget(target, ifVersion))) {
        throw new Conflict(`storage target ${target.id} is not at version ${ifVersion}; reload it`);
      }
      await tx.enqueue(
        this.targetAudit(
          caller,
          target,
          before,
          before ? 'storage-target.updated' : 'storage-target.created',
        ),
      );
    });
  }

  // --- authorization -------------------------------------------------------------------------------

  /**
   * The files group, strictly, as MTS and MAM's files read enforce it: HSM knows the channel and
   * nothing else about the asset (not its category), so a grant narrowed to a category is refused.
   */
  private authorizeFiles(caller: Caller, permission: 'asset:read' | 'asset:restore'): void {
    const decision = canEnforce(caller.policy, permission, {
      type: 'asset',
      channelId: caller.channelId,
      fieldGroup: 'files',
    });
    if (!decision.allowed)
      throw new Forbidden(decision.reason ?? `${permission} on files required`);
  }

  /** `storage:admin` in the channel — or, for a platform-wide target (`channelId` absent), unscoped. */
  private authorizeAdmin(caller: Caller, channelId: string | undefined): void {
    const context =
      channelId !== undefined ? { type: 'storage-target', channelId } : { type: 'storage-target' };
    if (!canEnforce(caller.policy, 'storage:admin', context).allowed) {
      throw new Forbidden(
        channelId === undefined
          ? 'an unscoped storage:admin is required for a platform-wide storage target'
          : 'storage:admin required',
      );
    }
  }

  private async requireTarget(id: string): Promise<StorageTarget> {
    const t = await this.store.target(id);
    if (!t) throw new OperationRefusal(`storage target ${id} does not exist`);
    return t;
  }

  // --- events ---------------------------------------------------------------------------------------

  private placedEvent(file: FileEntry, correlationId?: string): OutboxRecord {
    return this.record('file.placed', file.channelId, correlationId, {
      assetId: file.assetId,
      renditionKind: file.kind,
      tier: file.storage.tier,
      path: file.storage.path,
      checksum: file.checksum,
      fileId: file.id,
      sizeBytes: file.sizeBytes,
      ...(file.variant !== undefined ? { variant: file.variant } : {}),
    } satisfies EventPayloads['file.placed']);
  }

  private fileAudit(
    after: FileEntry,
    before: FileEntry | undefined,
    action: string,
    correlationId?: string,
    actor: { kind: 'service' | 'user'; id: string } = SYSTEM,
  ): OutboxRecord {
    return this.record(
      'audit.recorded',
      after.channelId,
      correlationId,
      {
        entityType: 'file',
        entityId: after.id,
        revision: after.version,
        action,
        origin: { service: 'hsm' },
        delta: delta(
          before as unknown as Record<string, unknown> | undefined,
          after as unknown as Record<string, unknown>,
        ),
      } satisfies EventPayloads['audit.recorded'],
      actor,
    );
  }

  private operationAudit(
    after: Operation,
    before: Operation | undefined,
    action: string,
  ): OutboxRecord {
    const strip = (o: Operation | undefined) => {
      if (!o) return undefined;
      const { holder: _h, leaseUntil: _l, bytesDone: _b, ...rest } = o;
      void _h;
      void _l;
      void _b;
      return rest as unknown as Record<string, unknown>;
    };
    return this.record('audit.recorded', after.channelId, after.correlationId, {
      entityType: 'file-operation',
      entityId: after.id,
      revision: after.attempts + (after.state === 'queued' ? 1 : 2),
      action,
      origin: { service: 'hsm' },
      delta: delta(strip(before), strip(after)!),
    } satisfies EventPayloads['audit.recorded']);
  }

  private targetAudit(
    caller: Caller | undefined,
    after: StorageTarget,
    before: StorageTarget | undefined,
    action: string,
  ): OutboxRecord {
    // A platform-wide target's audit lands in the platform's own stream: `platform`.
    return this.record(
      'audit.recorded',
      after.channelId ?? 'platform',
      caller?.correlationId,
      {
        entityType: 'storage-target',
        entityId: after.id,
        revision: after.version,
        action,
        origin: { service: 'hsm' },
        delta: delta(
          before as unknown as Record<string, unknown> | undefined,
          after as unknown as Record<string, unknown>,
        ),
      } satisfies EventPayloads['audit.recorded'],
      caller ? { kind: 'user', id: caller.userId } : SYSTEM,
    );
  }

  private record(
    type: string,
    channelId: string,
    correlationId: string | undefined,
    payload: object,
    actor: { kind: 'service' | 'user'; id: string } = SYSTEM,
  ): OutboxRecord {
    const check = validatePayload(type, payload);
    if (!check.valid) {
      throw new Error(
        `${type} does not match its schema: ${check.errors.map((e) => `${e.path} ${e.message}`).join('; ')}`,
      );
    }
    const envelope = buildEnvelope({
      type,
      channelId,
      payload: payload as Record<string, unknown>,
      actor,
      ...(correlationId !== undefined ? { correlationId } : {}),
    });
    const headers = this.traceHeaders();
    return {
      id: envelope.messageId,
      message: {
        id: envelope.messageId,
        subject: subjectFor(channelId, type),
        body: envelope,
        ...(headers !== undefined ? { headers } : {}),
      },
    };
  }
}

export type { Tier };
