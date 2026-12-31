// The playout's side of an export (EP-31.8; hsm.md §13e, doc 14 §4–5)
// ◆ CORRECTNESS-CRITICAL — two reviewers and pairing; not AI-fast-tracked (AGENTS.md §5.7).
//
// A playlist names each file by the path the PLAYOUT HOST opens, and HSM copies the file to where
// that path leads. The two must agree, or the channel airs nothing. So one function decides where a
// file goes under a destination (`exportKey`), and both sides are made from it: the directory HSM
// writes to, and, through the profile's rewrite (`playoutPath`), the path the playlist carries.
//
// A file is named by its CONTENT, the first 16 digits of its SHA-256. A rendition made again is
// another file beside the old one, so a copy never replaces bytes a playlist already on air is
// reading, and sending a schedule twice finds its files already there.

import { ValidationError } from '@atlas/service-kit';
import { CHANNEL, parseAvailability, type AvailabilityQuery, type FileEntry } from './file.ts';

export const PATH_STYLES = ['windows', 'posix'] as const;
export type PathStyle = (typeof PATH_STYLES)[number];

/** The destination's root as the playout host sees it, and whose separator joins a path to it. */
export interface PathRewrite {
  playoutRoot: string;
  pathStyle: PathStyle;
}

/** What Scheduling asks before it writes a playlist: these files, there, seen from the playout. */
export interface PlayoutFilesRequest {
  channelId: string;
  /** A name on the allow-list (export-destinations.ts). */
  destination: string;
  pathRewrite: PathRewrite;
  files: AvailabilityQuery[];
}

/** HSM's word on one of them. Everything after `status` is what the playlist says of the file. */
export interface PlayoutFile extends AvailabilityQuery {
  found: boolean;
  fileId?: string;
  tier?: FileEntry['storage']['tier'];
  status?: FileEntry['storage']['status'];
  /** Where the copy will be, from the playout host's side. Absent: the file's type is not recorded. */
  path?: string;
  /** The copy's modification time. */
  modifiedAt?: string;
  /** The bytes the playlist is about: the export refuses any others. */
  sha256?: string;
  sizeBytes?: number;
  technical?: Record<string, unknown>;
}

const FILE_TYPE = /^[a-z0-9]{1,10}$/;
/** Windows opens a path of 259 characters, and Cinegy is a Windows program. */
const WINDOWS_PATH_MAX = 259;

/**
 * Where a file goes under a destination's root: `<channel>/<asset>-<kind>[.<variant>]-<sha16>.<type>`.
 * `undefined` for a file whose type was never recorded: a playout tells a file by its extension.
 */
export function exportKey(
  file: Pick<FileEntry, 'channelId' | 'assetId' | 'kind' | 'variant' | 'checksum' | 'technical'>,
): string | undefined {
  const type = file.technical?.['fileType'];
  if (typeof type !== 'string' || !FILE_TYPE.test(type)) return undefined;
  const kind = file.variant !== undefined ? `${file.kind}.${file.variant}` : file.kind;
  return `${file.channelId}/${file.assetId}-${kind}-${file.checksum.value.slice(0, 16)}.${type}`;
}

/** The same place from the playout host's side. A root that ends in its separator (`D:\`) keeps one. */
export function playoutPath(rewrite: PathRewrite, key: string): string {
  const separator = rewrite.pathStyle === 'windows' ? '\\' : '/';
  const root = rewrite.playoutRoot.endsWith(separator)
    ? rewrite.playoutRoot
    : `${rewrite.playoutRoot}${separator}`;
  const path = `${root}${key.split('/').join(separator)}`;
  if (rewrite.pathStyle === 'windows' && path.length > WINDOWS_PATH_MAX) {
    throw new ValidationError(
      `the playout would be given a path of ${path.length} characters, and Windows opens ${WINDOWS_PATH_MAX}: shorten the profile's playoutRoot`,
    );
  }
  return path;
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/** The root's grammar is Scheduling's, held at every save of a profile. Here: that it is a path. */
export function parsePathRewrite(value: unknown): PathRewrite {
  const { playoutRoot, pathStyle } = isRecord(value) ? value : {};
  if (
    typeof playoutRoot !== 'string' ||
    playoutRoot === '' ||
    playoutRoot.length > 260 ||
    [...playoutRoot].some((c) => c.charCodeAt(0) < 0x20)
  ) {
    throw new ValidationError('pathRewrite.playoutRoot must be a path of 1–260 characters');
  }
  if (!(PATH_STYLES as readonly unknown[]).includes(pathStyle)) {
    throw new ValidationError(`pathRewrite.pathStyle must be one of ${PATH_STYLES.join(', ')}`);
  }
  return { playoutRoot, pathStyle: pathStyle as PathStyle };
}

export function parsePlayoutFiles(body: unknown): PlayoutFilesRequest {
  if (!isRecord(body)) throw new ValidationError('the body must be an object');
  const { channelId, destination } = body;
  if (typeof channelId !== 'string' || !CHANNEL.test(channelId)) {
    throw new ValidationError('channelId is required: letters, digits, _ and -');
  }
  if (typeof destination !== 'string' || destination === '') {
    throw new ValidationError('destination is required');
  }
  return {
    channelId,
    destination,
    pathRewrite: parsePathRewrite(body['pathRewrite']),
    files: parseAvailability(body),
  };
}
