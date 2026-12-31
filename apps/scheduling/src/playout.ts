// HSM, asked to carry a playlist to a control room (EP-31.7; scheduling.md §13f, hsm.md §13e–13f)
// ◆ CORRECTNESS-CRITICAL — two reviewers and pairing; not AI-fast-tracked (DoD §7).
//
// Two signed internal calls. What each file will be called on the playout host, and what was
// measured of it: a READ key, as for availability. Then the playlist and the files it names, to
// deliver: a key of its own (`hsm-export-keys`), which opens nothing else at HSM.
//
// A refusal (4xx) and HSM being away are different things. A refusal is HSM's word on this playlist
// and will be the same tomorrow (`PlayoutRefusal`); anything else is worth asking again, and asking
// again with the same id is the same export.

import { signInternal, INTERNAL_SIGNATURE_HEADER } from '@atlas/service-kit';
import type { RenditionQuery } from './availability.ts';
import type { PathRewrite } from './export-profiles.ts';
import type { KnownMedia } from './playlist.ts';

/** HSM's word on one file (hsm `POST /internal/v1/playout/files`). */
export interface PlayoutFile extends RenditionQuery {
  found: boolean;
  /** Where its copy will be, from the playout host's side. Absent: the file's type is not known. */
  path?: string;
  modifiedAt?: string;
  sha256?: string;
  technical?: Record<string, unknown>;
}

export interface PlayoutFilesRequest {
  channelId: string;
  destination: string;
  pathRewrite: PathRewrite;
  files: readonly RenditionQuery[];
}

/** What HSM is asked to deliver (hsm `POST /internal/v1/playout/exports`). */
export interface PlayoutExportRequest {
  id: string;
  channelId: string;
  scheduleId: string;
  destination: string;
  format: string;
  pathRewrite: PathRewrite;
  playlist: { name: string; text: string };
  files: { assetId: string; kind: string; sha256: string; path: string }[];
}

/** HSM will not do this, and would not if it were asked again. */
export class PlayoutRefusal extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PlayoutRefusal';
  }
}

export interface PlayoutTransport {
  /** Throws a `PlayoutRefusal`, or anything else when HSM cannot say. */
  files(request: PlayoutFilesRequest): Promise<PlayoutFile[]>;
  /** HSM has it once this resolves. Idempotent by the request's id. `request` is its JSON. */
  deliver(request: string): Promise<void>;
}

const FILES = '/internal/v1/playout/files';
const EXPORTS = '/internal/v1/playout/exports';
/** HSM's bound on one question (hsm `MAX_AVAILABILITY_QUERIES`). */
const BATCH = 1000;

export function hsmPlayout(options: {
  origin: string;
  /** The first of `hsm-read-keys`, as for availability. */
  readKey: string;
  /** The first of `hsm-export-keys`. */
  exportKey: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}): PlayoutTransport {
  const doFetch = options.fetchImpl ?? fetch;
  const post = async (path: string, key: string, body: string): Promise<unknown> => {
    const res = await doFetch(new URL(path, options.origin), {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        [INTERNAL_SIGNATURE_HEADER]: signInternal(key, { method: 'POST', path, body }),
      },
      body,
      signal: AbortSignal.timeout(options.timeoutMs ?? 10_000),
    });
    const text = await res.text();
    if (res.ok) return JSON.parse(text);
    // A 401 is this deployment's keys, not this playlist: an operator can put it right.
    const refused = res.status >= 400 && res.status < 500 && ![401, 408, 429].includes(res.status);
    if (refused) throw new PlayoutRefusal(detailOf(text));
    throw new Error(`HSM ${path}: ${res.status} ${text.slice(0, 500)}`);
  };
  return {
    async files({ files, ...rest }) {
      const answers: PlayoutFile[] = [];
      for (let i = 0; i < files.length; i += BATCH) {
        const body = JSON.stringify({ ...rest, files: files.slice(i, i + BATCH) });
        const answer = (await post(FILES, options.readKey, body)) as { files?: PlayoutFile[] };
        if (!Array.isArray(answer.files)) throw new Error('HSM playout files: no files in answer');
        answers.push(...answer.files);
      }
      return answers;
    },
    async deliver(request) {
      await post(EXPORTS, options.exportKey, request);
    },
  };
}

/**
 * For tests: HSM with every file it is asked about, each 30 minutes of 1080i, or as `file` says.
 * `answer` is what a delivery meets: it may throw.
 */
export function fakePlayout(
  options: {
    file?: (query: RenditionQuery) => Partial<PlayoutFile>;
    answer?: () => void | Promise<void>;
  } = {},
): PlayoutTransport & { asked: PlayoutFilesRequest[]; delivered: PlayoutExportRequest[] } {
  const asked: PlayoutFilesRequest[] = [];
  const delivered: PlayoutExportRequest[] = [];
  return {
    asked,
    delivered,
    async files(request) {
      asked.push(request);
      return request.files.map((query) => ({
        ...query,
        found: true,
        path: `${request.pathRewrite.playoutRoot}\\${request.channelId}\\${query.assetId}.mxf`,
        modifiedAt: '2026-09-01T10:00:00.000Z',
        sha256: 'a'.repeat(64),
        technical: {
          durationSec: 1800,
          width: 1920,
          height: 1080,
          aspectRatio: '16:9',
          frameRate: 25,
          progressive: false,
          audioTracks: [2],
        },
        ...options.file?.(query),
      }));
    },
    async deliver(request) {
      delivered.push(JSON.parse(request) as PlayoutExportRequest);
      await options.answer?.();
    },
  };
}

/** The sentence in a problem document, else the body. */
function detailOf(text: string): string {
  try {
    const problem = JSON.parse(text) as { detail?: unknown; title?: unknown };
    const said = problem.detail ?? problem.title;
    if (typeof said === 'string' && said !== '') return said;
  } catch {
    // Not a problem document.
  }
  return text.slice(0, 500);
}

/** What the playlist says of a file: HSM's answer, each measurement only if it is what it should be. */
export function playoutMedia(file: PlayoutFile): KnownMedia {
  const t = file.technical ?? {};
  const number = (key: string) => (typeof t[key] === 'number' ? { [key]: t[key] } : {});
  const tracks = t['audioTracks'];
  return {
    ...(file.path !== undefined ? { path: file.path } : {}),
    ...(file.modifiedAt !== undefined ? { modifiedAt: file.modifiedAt } : {}),
    ...number('durationSec'),
    ...number('width'),
    ...number('height'),
    ...number('frameRate'),
    ...(typeof t['aspectRatio'] === 'string' ? { aspectRatio: t['aspectRatio'] } : {}),
    ...(typeof t['progressive'] === 'boolean' ? { progressive: t['progressive'] } : {}),
    ...(Array.isArray(tracks) && tracks.every((n) => typeof n === 'number')
      ? { audioTracks: tracks }
      : {}),
  };
}
