// A schedule sent to a control room (EP-31.7; hsm.md §6.1, §13f)
// ◆ CORRECTNESS-CRITICAL — two reviewers and pairing; not AI-fast-tracked (AGENTS.md §5.7).
//
// Scheduling writes the playlist; HSM carries it, with every file it names, to a destination on the
// deployment's allow-list. An export is one record here and one operation per file on the ordinary
// queue (operation.ts), so a copy is leased, retried and given up like any other:
//
//   copying     each file copied to the destination, its bytes hashed against the ledger's
//   publishing  every file is there: the playlist is written, LAST, so a playout that sees the new
//               list finds everything it names, and an export that fails leaves the last good list
//               where it was
//   completed   `playout.export.completed`
//   failed      `playout.export.failed`, and an alert: a channel is waiting for it
//
// The export is settled from its operations' states by a pass the worker runs
// (`HsmService.settleExports`), as a restore is: two files finishing at once cannot each see the
// other as unfinished.
//
// One destination holds one playlist per name, and at most one open export writes it: a newer export
// ends the older one, and publishes only when the older one's writer has stopped.

import { ValidationError } from '@atlas/service-kit';
import { CHANNEL, FILE_KINDS, type FileKind } from './file.ts';
import { parsePathRewrite, type PathRewrite } from './playout.ts';

export const EXPORT_STATES = ['copying', 'publishing', 'completed', 'failed'] as const;
export type ExportState = (typeof EXPORT_STATES)[number];

/** One file of an export, as it was when the playlist was written. */
export interface ExportFile {
  fileId: string;
  assetId: string;
  kind: FileKind;
  sha256: string;
  sizeBytes: number;
  /** The copy's modification time, which the playlist states. */
  modifiedAt: string;
  /** Where it goes, under the destination's root. */
  key: string;
  operationId: string;
}

export interface PlayoutExport {
  /** Scheduling's id for it: asking again with the same id is the same export. */
  id: string;
  channelId: string;
  scheduleId: string;
  destination: string;
  format: string;
  /** The playlist's place under the root. Its text is kept beside the record (store.ts). */
  playlistKey: string;
  files: ExportFile[];
  state: ExportState;
  /** The operation writing the playlist, once every file is there. */
  publishOperationId?: string;
  /** Playlist writers of the exports this one replaced: it does not write while one still runs. */
  waitsFor?: string[];
  error?: string;
  correlationId?: string;
  version: number;
  createdAt: string;
  updatedAt: string;
  completedAt?: string;
}

/** What Scheduling asks for. `path` is what the playlist calls the file; HSM must agree. */
export interface ExportRequest {
  id: string;
  channelId: string;
  scheduleId: string;
  destination: string;
  format: string;
  pathRewrite: PathRewrite;
  playlist: { name: string; text: string };
  files: { assetId: string; kind: FileKind; sha256: string; path: string }[];
}

/** The export on the wire (hsm.yaml `PlayoutExport`). */
export function exportView(e: PlayoutExport): object {
  const { waitsFor: _w, correlationId: _c, ...rest } = e;
  void _w;
  void _c;
  return rest;
}

const ULID = /^[0-9A-HJKMNP-TV-Z]{26}$/;
const SHA256 = /^[0-9a-f]{64}$/;
/** One plain file name: no separator, not hidden, nothing a share would refuse. */
const FILE_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,119}$/;
/** A day of short items is a few hundred; this bounds one request's work. */
export const MAX_EXPORT_FILES = 5000;
/** A real day's list is about a megabyte. */
export const MAX_PLAYLIST_BYTES = 8 * 1024 * 1024;
/** The request that carries it: the text again as JSON, and the files' names. */
export const EXPORT_BODY_LIMIT = 16 * 1024 * 1024;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

export function parseExportRequest(body: unknown): ExportRequest {
  if (!isRecord(body)) throw new ValidationError('the body must be an object');
  const { id, channelId, scheduleId, destination, format, playlist, files } = body;
  if (typeof id !== 'string' || !ULID.test(id)) throw new ValidationError('id must be a ULID');
  if (typeof channelId !== 'string' || !CHANNEL.test(channelId)) {
    throw new ValidationError('channelId is required: letters, digits, _ and -');
  }
  if (typeof scheduleId !== 'string' || !ULID.test(scheduleId)) {
    throw new ValidationError('scheduleId must be a ULID');
  }
  if (typeof destination !== 'string' || destination === '') {
    throw new ValidationError('destination is required');
  }
  if (typeof format !== 'string' || !/^[a-z0-9-]{1,40}$/.test(format)) {
    throw new ValidationError('format must be lower-case letters, digits and dashes');
  }
  if (
    !isRecord(playlist) ||
    typeof playlist['name'] !== 'string' ||
    !FILE_NAME.test(playlist['name']) ||
    typeof playlist['text'] !== 'string' ||
    playlist['text'] === ''
  ) {
    throw new ValidationError('playlist must be { name, text }: a plain file name and its content');
  }
  if (Buffer.byteLength(playlist['text']) > MAX_PLAYLIST_BYTES) {
    throw new ValidationError(`the playlist is larger than ${MAX_PLAYLIST_BYTES} bytes`);
  }
  if (!Array.isArray(files) || files.length === 0 || files.length > MAX_EXPORT_FILES) {
    throw new ValidationError(`files must be an array of 1–${MAX_EXPORT_FILES} files`);
  }
  return {
    id,
    channelId,
    scheduleId,
    destination,
    format,
    pathRewrite: parsePathRewrite(body['pathRewrite']),
    playlist: { name: playlist['name'], text: playlist['text'] },
    files: files.map((f: unknown, i) => {
      const { assetId, kind, sha256, path } = isRecord(f) ? f : {};
      if (typeof assetId !== 'string' || !ULID.test(assetId)) {
        throw new ValidationError(`files[${i}].assetId must be a ULID`);
      }
      if (!(FILE_KINDS as readonly unknown[]).includes(kind)) {
        throw new ValidationError(`files[${i}].kind must be one of ${FILE_KINDS.join(', ')}`);
      }
      if (typeof sha256 !== 'string' || !SHA256.test(sha256)) {
        throw new ValidationError(`files[${i}].sha256 must be 64 hex digits`);
      }
      if (typeof path !== 'string' || path === '') {
        throw new ValidationError(`files[${i}].path is required`);
      }
      return { assetId, kind: kind as FileKind, sha256, path };
    }),
  };
}
