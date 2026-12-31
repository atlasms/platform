// Integrity sweeps (EP-36.5; FR-HSM-4, hsm.md §6.2 and §13d): every stored copy read back and hashed,
// the oldest check first, at a bounded rate.
//
// A copy is the file's primary or one of its replicas. What a sweep finds is acted on by the service:
// a corrupt primary is quarantined, then repaired from a good replica; a corrupt replica is dropped
// and copied again. A storage target that cannot be reached is never taken for corruption.

import { Transform, type Readable, type TransformCallback } from 'node:stream';
import { digestOf, StorageArchived, StorageMissing, type StorageDriver } from './driver.ts';
import type { FileEntry, Replica } from './file.ts';

/** One stored copy: the primary, or with `replica`, that one. */
export interface StoredCopy {
  file: FileEntry;
  replica?: Replica;
}

/** What reading a copy said. */
export type Reading =
  | { is: 'intact' }
  /** In an archive, where reading means a paid thaw: it is there, with its size. */
  | { is: 'archived' }
  | { is: 'corrupt'; reason: string; actual?: string }
  | { is: 'unreadable'; reason: string };

export type SweepOutcome =
  /** `sweep.everyDays` is 0. */
  | 'off'
  /** Another replica is sweeping. */
  | 'busy'
  /** Nothing is due. */
  | 'idle'
  /** The copy's storage target does not answer: left alone for a while, with all it holds. */
  | 'target-down'
  | 'verified'
  | 'archived'
  | 'corrupt'
  | 'unreadable'
  /** The copy was moved or replaced while it was being read. */
  | 'changed';

export interface SweepStep {
  outcome: SweepOutcome;
  copy?: StoredCopy;
  bytes: number;
  reason?: string;
}

/** The sweep's lease went to another replica while a copy was being read. */
export class SweepLeaseLost extends Error {}

/**
 * Bytes per second, over every copy one sweep reads. A stall is not caught up with a burst: at most
 * one second's worth is owed.
 */
export class Pace {
  private paidUntil = 0;
  bytes = 0;

  /** How long to wait after reading `bytes`, in ms. */
  owed(bytes: number, bytesPerSec: number): number {
    const now = Date.now();
    this.bytes += bytes;
    this.paidUntil = Math.max(this.paidUntil, now - 1000) + (bytes / bytesPerSec) * 1000;
    return Math.max(0, this.paidUntil - now);
  }
}

const RENEW_EVERY_MS = 20_000;

/** Pass bytes on no faster than the pace, and keep the sweep's lease while they flow. */
function paced(pace: Pace, bytesPerSec: number, renew: () => Promise<boolean>): Transform {
  let renewed = Date.now();
  return new Transform({
    transform(chunk: Buffer, _enc, done: TransformCallback) {
      const next = (): void => {
        const wait = pace.owed(chunk.length, bytesPerSec);
        if (wait < 5) done(null, chunk);
        else setTimeout(() => done(null, chunk), wait);
      };
      if (Date.now() - renewed < RENEW_EVERY_MS) return next();
      renewed = Date.now();
      renew().then((held) => (held ? next() : done(new SweepLeaseLost())), done);
    },
  });
}

/** Read one copy to its end and compare it with the ledger. */
export async function readCopy(
  driver: StorageDriver,
  path: string,
  expected: { sha256: string; sizeBytes: number },
  pacing: { pace: Pace; bytesPerSec: number; renew: () => Promise<boolean> },
): Promise<Reading> {
  const wrongSize = (found: number): Reading => ({
    is: 'corrupt',
    reason: `it is ${found} bytes long, not ${expected.sizeBytes}`,
  });
  try {
    const source: Readable = await driver.read(path);
    const through = paced(pacing.pace, pacing.bytesPerSec, pacing.renew);
    source.once('error', (err) => through.destroy(err));
    through.once('close', () => source.destroy());
    const found = await digestOf(source.pipe(through));
    if (found.sha256 === expected.sha256) return { is: 'intact' };
    return {
      is: 'corrupt',
      reason: `its bytes hash to ${found.sha256}, not the ledger's ${expected.sha256}`,
      actual: found.sha256,
    };
  } catch (err) {
    if (err instanceof SweepLeaseLost) throw err;
    if (err instanceof StorageMissing) return { is: 'corrupt', reason: 'its bytes are missing' };
    if (!(err instanceof StorageArchived)) {
      return { is: 'unreadable', reason: (err as Error).message };
    }
  }
  try {
    const there = await driver.stat(path);
    if (!there) return { is: 'corrupt', reason: 'its bytes are missing' };
    return there.sizeBytes === expected.sizeBytes ? { is: 'archived' } : wrongSize(there.sizeBytes);
  } catch (err) {
    return { is: 'unreadable', reason: (err as Error).message };
  }
}
