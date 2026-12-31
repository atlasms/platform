// The playlist a playout loads (EP-31.6; scheduling.md §6.1, §13e; doc 14)
// ◆ CORRECTNESS-CRITICAL — two reviewers and pairing; not AI-fast-tracked (DoD §7).
//
// A SERIALIZER is a strategy: one per export format, behind one interface, so a playout that is not
// Cinegy is a new file and a new entry in serializers.ts, and nothing else in Scheduling changes. It
// is pure: the same input gives the same bytes. Everything it needs is handed to it (the reel, what
// HSM says of each file, the channel's format, the ids minted for this schedule), so it reads no
// clock, no store and no network.
//
// It is FAIL-CLOSED. A playlist airs unattended, so what it cannot state exactly it refuses, naming
// every item at fault in one answer (`PlaylistRefusal`), and no playlist exists. Approval is not
// judged here: that is the air gate's (air-gate.ts), which runs first.

import { DEFAULT_RENDITION, renditionKey } from './availability.ts';
import type { ExportFormat } from './export-profiles.ts';

import { inReelOrder, type ScheduleItem } from './schedule.ts';

/**
 * One file as the playout will find it — HSM's word: where the copy is from the playout host's side,
 * and what MTS measured on it. A measurement that was never made is absent, and refused.
 */
export interface PlayoutMedia {
  path: string;
  /** The file's modification time, as the copy carries it. */
  modifiedAt: string;
  durationSec?: number;
  width?: number;
  height?: number;
  aspectRatio?: string;
  frameRate?: number;
  progressive?: boolean;
  /** How many channels each audio track carries, in the file's order. */
  audioTracks?: readonly number[];
}

/** One item of the reel with the file it airs. */
export interface PlaylistClip {
  itemId: string;
  title: string;
  /** When the reel says it starts, and how long its slot is. */
  start: string;
  durationSec: number;
  /** A time-locked anchor (data-model §3.4). */
  fixed: boolean;
  mediaIn?: string;
  mediaOut?: string;
  media: PlayoutMedia;
}

/** The channel's picture format, as the playout names it: `1920x1080 16:9 25i`. */
export interface TvFormat {
  text: string;
  width: number;
  height: number;
  aspect: string;
  rate: 25 | 50;
  progressive: boolean;
}

/** The ids a playlist carries, minted once per schedule and kept, so a re-export is the same list. */
export interface PlaylistGuids {
  playlist: string;
  program: string;
  block: string;
  items: ReadonlyMap<string, string>;
}

export interface PlaylistInput {
  /** What the operator sees the list called in the playout. */
  name: string;
  tvFormat: TvFormat;
  /** How many output channels the playout's audio mapping has. */
  audioOutputs: number;
  clips: readonly PlaylistClip[];
  guids: PlaylistGuids;
}

export type PlaylistProblemReason =
  | 'empty'
  | 'live-item'
  | 'media-missing'
  | 'metadata-missing'
  | 'frame-rate'
  | 'in-out'
  | 'overlap'
  | 'runs-over';

export interface PlaylistProblem {
  /** Absent for a problem of the whole list. */
  itemId?: string;
  reason: PlaylistProblemReason;
  message: string;
}

/** The reel cannot be written as this playlist: every reason, in reel order. */
export class PlaylistRefusal extends Error {
  readonly problems: readonly PlaylistProblem[];
  constructor(problems: readonly PlaylistProblem[]) {
    super(problems.map((p) => p.message).join('; '));
    this.name = 'PlaylistRefusal';
    this.problems = problems;
  }
}

export interface PlaylistSerializer {
  readonly format: ExportFormat;
  /** The file's extension, as the playout expects it. */
  readonly extension: string;
  /** The playlist's text, or a `PlaylistRefusal`. */
  serialize(input: PlaylistInput): string;
}

const TV_FORMAT = /^([1-9]\d{2,3})x([1-9]\d{2,3}) ([1-9]\d?:[1-9]\d?) (25i|25p|50p)$/;

/** `3840x2160 16:9 50p` → its parts; undefined for a format Atlas cannot write (doc 14 §5). */
export function parseTvFormat(text: string): TvFormat | undefined {
  const m = TV_FORMAT.exec(text);
  if (!m) return undefined;
  const [, width, height, aspect, scan] = m as unknown as [string, string, string, string, string];
  return {
    text,
    width: Number(width),
    height: Number(height),
    aspect,
    rate: scan === '50p' ? 50 : 25,
    progressive: scan !== '25i',
  };
}

/** What is known of a file before it is held to what a playlist needs. */
export type KnownMedia = Partial<PlayoutMedia>;

/**
 * The reel as clips: each top-level item with the file it airs.
 *
 * A LIVE item is refused. How a playout is told to go to the studio, and to come back, is not in
 * any sample we hold, nor in Cinegy's published format (doc 14 §5), and a guess would be found out
 * on air. Its sub-schedule goes with it: those clips play inside the live programme.
 */
export function playlistClips(
  items: readonly ScheduleItem[],
  media: ReadonlyMap<string, KnownMedia>,
): PlaylistClip[] {
  const problems: PlaylistProblem[] = [];
  const clips: PlaylistClip[] = [];
  for (const item of inReelOrder(items)) {
    if (item.parentItemId !== undefined) continue;
    const title = item.mediaTitle?.trim() || item.mediaId || item.id;
    if (item.itemType === 'live' || item.mediaId === undefined) {
      problems.push({
        itemId: item.id,
        reason: 'live-item',
        message: `${title} at ${item.start} is live: a playlist with a live item cannot be written yet`,
      });
      continue;
    }
    const kind = item.renditionKind ?? DEFAULT_RENDITION;
    const file = media.get(renditionKey(item.mediaId, kind));
    if (!file) {
      problems.push({
        itemId: item.id,
        reason: 'media-missing',
        message: `${title} at ${item.start} has no ${kind} file to send`,
      });
      continue;
    }
    const { path, modifiedAt } = file;
    if (path === undefined || modifiedAt === undefined) {
      problems.push({
        itemId: item.id,
        reason: 'metadata-missing',
        message: `${title} at ${item.start}: the type of its ${kind} file was never recorded; transcode it again`,
      });
      continue;
    }
    clips.push({
      itemId: item.id,
      title,
      start: item.start,
      durationSec: item.durationSec,
      fixed: item.fixed,
      ...(item.mediaIn !== undefined ? { mediaIn: item.mediaIn } : {}),
      ...(item.mediaOut !== undefined ? { mediaOut: item.mediaOut } : {}),
      media: { ...file, path, modifiedAt },
    });
  }
  if (problems.length > 0) throw new PlaylistRefusal(problems);
  return clips;
}
