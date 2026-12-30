// Cinegy Air's playlist, `mcrs_playlist` (EP-31.6; doc 14) ◆ CORRECTNESS-CRITICAL (DoD §7).
//
// Written from a real playlist of a channel on air: the fixture test rebuilds one with this module
// and compares the bytes. What that sample does not show comes from Cinegy's published format, and
// what neither shows is refused rather than guessed (doc 14 §5 says which is which).
//
// Two units, kept consistent by counting FRAMES once and writing both from the count:
//   - an item's `src_in`/`src_out`/`in`/`out` are timecodes, `HH:MM:SS:FF`, and FF counts 25 to the
//     second in a 50p channel too (a frame of it is two pictures);
//   - `duration` and a clip's `start`/`stop`/`mstart`/`mstop` are seconds.
// So a rate that is not 25 or 50 has no timecode here, and is refused.
//
// `src_in`/`src_out` are the whole file; `in`/`out` are the part that plays, inside it. The timeline
// describes the whole file whatever the part.

import { create } from 'xmlbuilder2';
import {
  PlaylistRefusal,
  type PlaylistClip,
  type PlaylistInput,
  type PlaylistProblem,
  type PlaylistProblemReason,
  type PlaylistSerializer,
} from './playlist.ts';

/** Timecode frames in a second, at 25i, 25p and 50p alike. */
const FRAMES = 25;
/** Cinegy's flag for a CLOCKED item: it starts at its `start`, whatever is playing. */
const CLOCKED = '0x10';
/**
 * How far a file may run past its slot, and how small a gap is no gap. The editor keeps an item's
 * length in whole seconds, so a file and its slot differ by up to half a second as a matter of
 * course; within this the reel plays back to back, as it reads.
 */
const TOLERANCE_SEC = 1;

const two = (n: number): string => String(n).padStart(2, '0');

function timecode(frames: number): string {
  const seconds = Math.floor(frames / FRAMES);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, frames % FRAMES]
    .map(two)
    .join(':');
}

/** `HH:MM:SS:FF` as frames; undefined when a field is out of range — FF past 24 above all. */
function framesOf(text: string): number | undefined {
  const m = /^(\d{2}):(\d{2}):(\d{2}):(\d{2})$/.exec(text);
  if (!m) return undefined;
  const [h, min, s, f] = m.slice(1).map(Number) as [number, number, number, number];
  if (min > 59 || s > 59 || f >= FRAMES) return undefined;
  return (h * 3600 + min * 60 + s) * FRAMES + f;
}

/**
 * `2027-01-12T11:45:30.037Z`, and no fraction on a whole second. Cinegy writes the milliseconds as
 * a bare number (its `.37Z` is 37 ms, where ISO reads 370). Three digits say the same to both.
 */
const modified = (iso: string): string => new Date(iso).toISOString().replace('.000Z', 'Z');

/** `05:30:00.000Z`: the time of day, in UTC. */
const clock = (iso: string): string => new Date(iso).toISOString().slice(11);

/** A title on one line: XML carries no control character, and Cinegy shows a line. */
const oneLine = (title: string): string =>
  title
    .replace(/[\ud800-\udfff]/gu, '\ufffd') // half of a surrogate pair is no character
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f\ufffe\uffff]+/g, ' ')
    .trim();

/** A clip with everything the format needs known, in frames. */
interface Planned {
  clip: PlaylistClip;
  /** The whole file. */
  file: number;
  in: number;
  out: number;
  clocked: boolean;
  width: number;
  height: number;
  aspect: string;
  rate: number;
  progressive: boolean;
  audioTracks: readonly number[];
}

function plan(clips: readonly PlaylistClip[]): Planned[] {
  const problems: PlaylistProblem[] = [];
  const planned: Planned[] = [];
  let previous: { slotEnd: number; playedEnd: number } | undefined;

  for (const clip of clips) {
    const refuse = (reason: PlaylistProblemReason, why: string): void => {
      problems.push({
        itemId: clip.itemId,
        reason,
        message: `${clip.title} at ${clip.start} ${why}`,
      });
    };
    const start = Date.parse(clip.start);
    const slotEnd = start + Math.round(clip.durationSec * 1000);
    const before = previous;
    // Until the file is understood, it is taken to fill its slot.
    previous = { slotEnd, playedEnd: slotEnd };
    if (before && start < before.slotEnd)
      refuse('overlap', 'starts before the item before it ends');

    const { durationSec, width, height, aspectRatio, frameRate, progressive, audioTracks } =
      clip.media;
    if (
      durationSec === undefined ||
      width === undefined ||
      height === undefined ||
      aspectRatio === undefined ||
      frameRate === undefined ||
      progressive === undefined ||
      audioTracks === undefined ||
      audioTracks.some((channels) => channels < 1)
    ) {
      refuse(
        'metadata-missing',
        'airs a file whose picture and sound were never recorded: transcode it again',
      );
      continue;
    }
    if (frameRate !== 25 && frameRate !== 50) {
      refuse(
        'frame-rate',
        `airs a file at ${Number(frameRate.toFixed(3))} frames a second, not 25 or 50`,
      );
      continue;
    }
    // Down to a whole frame, never up: the list must not ask for a picture past the file's end.
    // The hundredth forgives the float (197.52 × 25 is not quite 4938).
    const file = Math.floor(durationSec * FRAMES + 0.01);
    const from = clip.mediaIn === undefined ? 0 : framesOf(clip.mediaIn);
    const to = clip.mediaOut === undefined ? file : framesOf(clip.mediaOut);
    if (from === undefined || to === undefined || from >= to || to > file) {
      refuse(
        'in-out',
        `plays ${clip.mediaIn ?? timecode(0)} to ${clip.mediaOut ?? timecode(file)} of a file that is ${timecode(file)} long`,
      );
      continue;
    }
    const played = (to - from) / FRAMES;
    if (played > clip.durationSec + TOLERANCE_SEC) {
      refuse(
        'runs-over',
        `plays for ${timecode(to - from)}, longer than its slot of ${timecode(Math.round(clip.durationSec * FRAMES))}`,
      );
      continue;
    }
    previous = { slotEnd, playedEnd: start + played * 1000 };
    planned.push({
      clip,
      file,
      in: from,
      out: to,
      // The first item, an anchor, and an item after dead air start by the clock. Without it the
      // playout would run straight on, and air the rest of the day early.
      clocked:
        before === undefined || clip.fixed || start - before.playedEnd > TOLERANCE_SEC * 1000,
      width,
      height,
      aspect: aspectRatio,
      rate: frameRate,
      progressive,
      audioTracks,
    });
  }
  if (clips.length === 0) {
    problems.push({ reason: 'empty', message: 'the schedule has nothing to send' });
  }
  if (problems.length > 0) throw new PlaylistRefusal(problems);
  return planned;
}

/** Each input channel to the output of the same number, and to no other. */
const directMatrix = (n: number): string =>
  Array.from({ length: n }, (_, row) =>
    Array.from({ length: n }, (_, col) => (row === col ? 1 : 0)).join(','),
  ).join(';');

function serialize(input: PlaylistInput): string {
  const items = plan(input.clips);
  const { guids } = input;
  const guid = (id: string | undefined, of: string): string => {
    if (id === undefined) throw new Error(`no playlist guid was minted for ${of}`);
    return `{${id.toUpperCase()}}`;
  };
  const audioMatrix = {
    name: `Default ${input.audioOutputs}`,
    description: `Default mapping, ${input.audioOutputs} channels, direct`,
    value: directMatrix(input.audioOutputs),
    default: 'True',
  };

  const root = create().ele('mcrs_playlist');
  root.ele('guid').txt(guid(guids.playlist, 'the playlist'));
  root.ele('version').txt('3');
  root.ele('TV_Format').txt(input.tvFormat.text);
  const program = root.ele('program', { name: oneLine(input.name) });
  program.ele('guid').txt(guid(guids.program, 'the program'));
  program.ele('detailKey').txt(`_${guids.program.slice(0, 8).toLowerCase()}`);
  const block = program.ele('block', { name: oneLine(input.name) });
  block.ele('guid').txt(guid(guids.block, 'the block'));

  for (const p of items) {
    const { clip } = p;
    const seconds = String(p.file / FRAMES);
    const item = block.ele('item', {
      name: oneLine(clip.title),
      src_in: timecode(0),
      src_out: timecode(p.file),
      in: timecode(p.in),
      out: timecode(p.out),
      type: 'clip',
      flags: p.clocked ? CLOCKED : '0',
      ...(p.clocked ? { start: clock(clip.start) } : {}),
    });
    item.ele('guid').txt(guid(guids.items.get(clip.itemId), `item ${clip.itemId}`));
    item.ele('FrameRate').txt(String(p.rate));
    item.ele('Aspect').txt(p.aspect);

    const timeline = item.ele('timeline', { duration: seconds, version: '5' });
    // `srcref` numbers the timeline's clips; the file's audio tracks are numbered in `track`, the
    // first left unsaid.
    let srcref = 0;
    const group = (attributes: Record<string, string>, track?: number): void => {
      timeline
        .ele('group', attributes)
        .ele('track')
        .ele('clip', {
          srcref: String(srcref++),
          start: '0',
          stop: seconds,
          mstart: '0',
          mstop: seconds,
        })
        .ele('quality', {
          src: clip.media.path,
          ...(track !== undefined && track > 0 ? { track: String(track) } : {}),
          id: '0',
        });
    };
    group({
      type: 'video',
      width: String(p.width),
      height: String(p.height),
      aspect: p.aspect,
      framerate: String(p.rate),
      progressive: p.progressive ? 'y' : 'n',
    });
    p.audioTracks.forEach((channels, track) =>
      group({ type: 'audio', channels: String(channels) }, track),
    );

    item.ele('src_path').txt(clip.media.path);
    item.ele('src_modified').txt(modified(clip.media.modifiedAt));
    item.ele('AudioMatrix', audioMatrix);
    item.ele('ActiveAspect').txt(p.aspect);
  }

  // `wellFormed` refuses what XML cannot carry instead of writing a file no parser reads.
  return `<?xml version="1.0"?>\r\n<!--cinegy air control playlist-->\r\n${root.end({ headless: true, wellFormed: true })}`;
}

export const mcrListSerializer: PlaylistSerializer = {
  format: 'mcrlist',
  extension: 'MCRlist',
  serialize,
};
