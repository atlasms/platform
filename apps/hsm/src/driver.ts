// The storage port (ADR-0009 §1): what HSM needs from a place bytes can live, and nothing more.
//
// Two implementations — a POSIX filesystem (driver-fs.ts) and S3-compatible object storage
// (driver-s3.ts) — held to ONE conformance suite (driver-conformance.ts). Every write hashes the
// bytes AS IT WRITES THEM: the checksum HSM records is of what reached storage, never a claim.
// A write is all or nothing — a reader never sees half a file under a key.

import { createHash, type Hash } from 'node:crypto';
import { Transform, Writable, type Readable, type TransformCallback } from 'node:stream';
import { pipeline } from 'node:stream/promises';

export interface Written {
  sizeBytes: number;
  /** Hex SHA-256 of the bytes written. */
  sha256: string;
}

export interface StorageDriver {
  readonly kind: 'fs' | 's3';
  /** Stream `source` to `key`, replacing anything there; resolves once the bytes are durable. */
  write(key: string, source: Readable): Promise<Written>;
  /**
   * The bytes at `key`; `StorageMissing` if there are none. With `range`, only bytes `start` to
   * `end` INCLUSIVE (HTTP's convention) — what a browser seeking a proxy asks for (ADR-0012). The
   * caller has checked the range against the file's size.
   */
  read(key: string, range?: ByteRange): Promise<Readable>;
  stat(key: string): Promise<{ sizeBytes: number } | undefined>;
  /**
   * Ask for the bytes at `key` to be readable: `ready` when they are, `thawing` when an archive has
   * been asked for them and is not done (EP-36.2). Asking again is how progress is checked, and
   * never asks the archive twice. `StorageMissing` if there are none.
   */
  prepare(key: string): Promise<'ready' | 'thawing'>;
  /** Idempotent: removing what is not there is not an error. */
  remove(key: string): Promise<void>;
  /** Readiness: can this target be written right now? Throws with the reason if not. */
  probe(): Promise<void>;
}

/** An inclusive byte range, `start` ≤ `end` < the file's size. */
export interface ByteRange {
  start: number;
  end: number;
}

/** The bytes a key names are not in storage. */
export class StorageMissing extends Error {
  readonly key: string;
  constructor(key: string) {
    super(`no bytes at ${key}`);
    this.name = 'StorageMissing';
    this.key = key;
  }
}

/** The bytes are in an archive and must be thawed (`prepare`) before they can be read. */
export class StorageArchived extends Error {
  readonly key: string;
  constructor(key: string) {
    super(`the bytes at ${key} are archived`);
    this.name = 'StorageArchived';
    this.key = key;
  }
}

const SEGMENT = /^[A-Za-z0-9._-]+$/;

/**
 * A storage key HSM will use: relative, `/`-separated, each segment plain — no `..`, no `.`, no
 * empty segment, nothing a filesystem or an object store would read as anything but a name. Keys
 * are HSM's own (`<channel>/<asset>/<kind>/<fileId>`), so a refusal here is a bug upstream.
 */
export function checkKey(key: string): void {
  if (key.length === 0 || key.length > 1024) throw new Error(`invalid storage key: length`);
  for (const segment of key.split('/')) {
    if (!SEGMENT.test(segment) || segment === '.' || segment === '..') {
      throw new Error(`invalid storage key: ${JSON.stringify(key)}`);
    }
  }
}

/** A pass-through that hashes and counts what flows through it. */
export class Hashing extends Transform {
  private readonly hash: Hash = createHash('sha256');
  bytes = 0;

  override _transform(chunk: Buffer, _enc: BufferEncoding, done: TransformCallback): void {
    this.hash.update(chunk);
    this.bytes += chunk.length;
    done(null, chunk);
  }

  /** Call once, after the stream has ended. */
  digest(): string {
    return this.hash.digest('hex');
  }
}

/** Read a stream to its end for its size and digest, keeping nothing. */
export async function digestOf(stream: Readable): Promise<Written> {
  const hashing = new Hashing();
  const discard = new Writable({ write: (_chunk, _enc, done) => done() });
  await pipeline(stream, hashing, discard);
  return { sizeBytes: hashing.bytes, sha256: hashing.digest() };
}
