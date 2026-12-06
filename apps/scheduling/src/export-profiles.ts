// Export profiles (EP-31.10; scheduling.md §13f) — how a channel's playlist leaves for its control
// room: the format it is serialized to, the destination HSM copies it to, and how a copied file is
// named from the playout host's side. The registry only: serializing (EP-31.6), the copy (31.7)
// and the rewrite itself (31.8) are the ◆ stories that read it.
//
// Decided 2026-12-06:
//   - `destination` is a NAME from the deployment's allow-list, which HSM owns (name → the directory
//     it writes to, and the channels that may use it). Scheduling never holds a path it would write
//     to, and asks HSM at every save whether the name exists for this channel. HSM away is a 503:
//     a profile naming a destination nobody checked is not saved.
//   - `pathRewrite` is `{ playoutRoot, pathStyle }` — the playout host's view of the destination's
//     root, and whose separator joins it to a file's path under it. One rule, nothing evaluated.

import { signInternal, INTERNAL_SIGNATURE_HEADER, ValidationError } from '@atlas/service-kit';

/** Tier 0: a serializer exists for each (scheduling.yaml `ExportProfileInput.format`). */
export const EXPORT_FORMATS = ['mcrlist'] as const;
export type ExportFormat = (typeof EXPORT_FORMATS)[number];

/** Tier 0: the separator and the root's grammar (scheduling.yaml `PathRewrite.pathStyle`). */
export const PATH_STYLES = ['windows', 'posix'] as const;
export type PathStyle = (typeof PATH_STYLES)[number];

export interface PathRewrite {
  playoutRoot: string;
  pathStyle: PathStyle;
}

export interface ExportProfileInput {
  name: string;
  format: ExportFormat;
  destination: string;
  pathRewrite: PathRewrite;
}

export interface ExportProfile extends ExportProfileInput {
  id: string;
  channelId: string;
  /** Bumped on every write; the audit revision and the compare-and-set token. */
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** HSM's word on one destination: its name and the channels that may export there. */
export interface DestinationView {
  name: string;
  channels: string[];
}

/** The allow-list, asked of HSM. Throws when it cannot say — a save is then a 503. */
export interface DestinationSource {
  list(): Promise<DestinationView[]>;
}

const NAME = /^[a-z0-9](?:[a-z0-9-]{0,62}[a-z0-9])?$/;
/** \\host\share — a host, then a share, each without separators or reserved characters. */
const UNC = /^\\\\[^\\/:*?"<>|\s]+\\[^\\/:*?"<>|]+(?:\\[^\\/:*?"<>|]+)*$/;
/** D:\ or D:\dir… — a drive, then segments. */
const DRIVE = /^[A-Za-z]:\\(?:[^\\/:*?"<>|]+(?:\\[^\\/:*?"<>|]+)*)?$/;
const POSIX = /^\/(?:[^/\0]+(?:\/[^/\0]+)*)?$/;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

/**
 * A root the playout host can resolve, in its own style — absolute, no `.` or `..` segment, no
 * trailing separator (the rewrite adds exactly one). `D:\` is the one root that ends in one.
 */
export function playoutRootProblem(root: string, style: PathStyle): string | undefined {
  if (root.length > 260) return 'playoutRoot is at most 260 characters';
  if ([...root].some((c) => c.charCodeAt(0) < 0x20)) {
    return 'playoutRoot carries a control character';
  }
  const separator = style === 'windows' ? '\\' : '/';
  const segments = root.split(separator);
  if (segments.some((s) => s === '.' || s === '..')) {
    return 'playoutRoot has a . or .. segment';
  }
  if (style === 'windows') {
    if (root.includes('/')) return 'a windows playoutRoot uses \\, not /';
    if (!UNC.test(root) && !DRIVE.test(root)) {
      return 'a windows playoutRoot is a share (\\\\host\\share) or a drive (D:\\dir), with no trailing \\';
    }
    return undefined;
  }
  if (!POSIX.test(root)) return 'a posix playoutRoot is an absolute path with no trailing /';
  return undefined;
}

const FIELDS = new Set(['name', 'format', 'destination', 'pathRewrite']);

/** The wire body to an input, or a 422 that names the field. */
export function parseExportProfileInput(body: unknown): ExportProfileInput {
  if (!isRecord(body)) throw new ValidationError('body must be an object');
  for (const key of Object.keys(body)) {
    if (!FIELDS.has(key)) throw new ValidationError(`${key} is not an export profile field`);
  }
  const { name, format, destination, pathRewrite } = body;
  if (typeof name !== 'string' || name.trim() === '' || name.trim().length > 120) {
    throw new ValidationError('name is required, at most 120 characters');
  }
  if (typeof format !== 'string' || !(EXPORT_FORMATS as readonly string[]).includes(format)) {
    throw new ValidationError(`format must be one of ${EXPORT_FORMATS.join(', ')}`);
  }
  if (typeof destination !== 'string' || !NAME.test(destination)) {
    throw new ValidationError(
      'destination must be a destination name (lower-case, digits, dashes)',
    );
  }
  if (!isRecord(pathRewrite)) {
    throw new ValidationError('pathRewrite must be { playoutRoot, pathStyle }');
  }
  for (const key of Object.keys(pathRewrite)) {
    if (key !== 'playoutRoot' && key !== 'pathStyle') {
      throw new ValidationError(`pathRewrite.${key} is not a path rewrite field`);
    }
  }
  const { playoutRoot, pathStyle } = pathRewrite;
  if (typeof pathStyle !== 'string' || !(PATH_STYLES as readonly string[]).includes(pathStyle)) {
    throw new ValidationError(`pathRewrite.pathStyle must be one of ${PATH_STYLES.join(', ')}`);
  }
  if (typeof playoutRoot !== 'string' || playoutRoot === '') {
    throw new ValidationError('pathRewrite.playoutRoot is required');
  }
  const problem = playoutRootProblem(playoutRoot, pathStyle as PathStyle);
  if (problem) throw new ValidationError(`pathRewrite: ${problem}`);
  return {
    name: name.trim(),
    format: format as ExportFormat,
    destination,
    pathRewrite: { playoutRoot, pathStyle: pathStyle as PathStyle },
  };
}

const PATH = '/internal/v1/export-destinations';

/** HSM's allow-list over a signed read (hsm `GET /internal/v1/export-destinations`). */
export function hsmDestinations(options: {
  origin: string;
  /** The first of `hsm-read-keys`, as for availability. */
  key: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): DestinationSource {
  const doFetch = options.fetchImpl ?? fetch;
  return {
    async list() {
      const res = await doFetch(new URL(PATH, options.origin), {
        method: 'GET',
        headers: {
          [INTERNAL_SIGNATURE_HEADER]: signInternal(options.key, {
            method: 'GET',
            path: PATH,
            body: '',
          }),
        },
        signal: AbortSignal.timeout(options.timeoutMs ?? 5_000),
      });
      if (!res.ok) throw new Error(`HSM export destinations: ${res.status} ${await res.text()}`);
      const parsed = (await res.json()) as { destinations?: unknown };
      if (!Array.isArray(parsed.destinations)) {
        throw new Error('HSM export destinations: no destinations in answer');
      }
      return parsed.destinations.filter(
        (d): d is DestinationView =>
          isRecord(d) &&
          typeof d['name'] === 'string' &&
          Array.isArray(d['channels']) &&
          d['channels'].every((c) => typeof c === 'string'),
      );
    },
  };
}

/** For the suites: a fixed allow-list. */
export const fakeDestinations = (destinations: DestinationView[]): DestinationSource => ({
  list: () => Promise.resolve(destinations),
});
