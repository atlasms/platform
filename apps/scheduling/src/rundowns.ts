// A bulletin from the newsroom in the program table (scheduling.md §13h, newsroom.md §6.1): what
// `rundown.ready` becomes in a reel. Pure; service.ts reads, decides and writes.
//
// It is ONE live item under the rundown's own id, with its clips as the sub-schedule (data-model
// §3.5), so that handing it over again replaces it. Overlaps are not looked at: as with any edit,
// `/validate` names them (§3.4).

import { ulid, type EventPayloads } from '@atlas/contracts';
import { renumber } from './copy.ts';
import { endOf, type Schedule, type ScheduleItem, WEB_OVERRIDES } from './schedule.ts';

export type RundownReady = EventPayloads['rundown.ready'];
type Clip = RundownReady['clips'][number];

/** The newest hand-off of a rundown that was dealt with. An older one that arrives late is passed over. */
export interface KnownRundown {
  id: string;
  channelId: string;
  /** The rundown's version as it was handed over. */
  version: number;
  /** The schedule its bulletin was last put in; absent when none was. */
  scheduleId?: string;
}

/** Frames in a second of a timecode, at 25i, 25p and 50p alike, as the playlist counts them (mcrlist.ts). */
const FRAMES = 25;

/** `HH:MM:SS:FF` (data-model §3.3). */
function timecode(frames: number): string {
  const seconds = Math.floor(frames / FRAMES);
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60, frames % FRAMES]
    .map((n) => String(n).padStart(2, '0'))
    .join(':');
}

/** What the control room and the web say of an item, which a new hand-off leaves as it is. */
const THEIRS = [
  'categoryId',
  'categoryTitle',
  'episode',
  'description',
  'repeat',
  'featured',
  ...WEB_OVERRIDES.map(([field]) => field),
] as const satisfies readonly (keyof ScheduleItem)[];

/**
 * The whole frames within the marks. Inside them and not around them: a clip that plays a frame more
 * than its time runs into the next.
 */
function framesIn({ inSec, outSec }: Clip): { from: number; to: number } {
  // A mark on a frame is that frame, whatever the division left over.
  const slack = 1e-6;
  const from = Math.ceil(inSec * FRAMES - slack);
  return { from, to: Math.max(from + 1, Math.floor(outSec * FRAMES + slack)) };
}

const plays = (i: ScheduleItem): string => JSON.stringify([i.mediaId, i.mediaIn, i.mediaOut]);

/** The reel with this bulletin in it, in place of what was there under its id. */
export function withBulletin(
  reel: readonly ScheduleItem[],
  scheduleId: string,
  rundown: RundownReady,
): ScheduleItem[] {
  const { rundownId } = rundown;
  const was = reel.find((i) => i.id === rundownId);
  const start = new Date(rundown.start).toISOString();
  const live: ScheduleItem = {
    description: '',
    repeat: false,
    featured: false,
    ...Object.fromEntries(
      THEIRS.flatMap((field) => (was?.[field] !== undefined ? [[field, was[field]]] : [])),
    ),
    id: rundownId,
    scheduleId,
    seq: was?.seq ?? reel.length,
    start,
    durationSec: rundown.durationSec,
    end: endOf(start, rundown.durationSec),
    fixed: true,
    itemType: 'live',
    mediaTitle: rundown.title,
  };

  // A clip that was there already, the same part of the same media, is the same item.
  const before = reel.filter((i) => i.parentItemId === rundownId);
  const clips = rundown.clips.map((clip, seq): ScheduleItem => {
    const { from, to } = framesIn(clip);
    const at = endOf(start, clip.offsetSec);
    const durationSec = (to - from) / FRAMES;
    const item: ScheduleItem = {
      id: '',
      scheduleId,
      parentItemId: rundownId,
      seq,
      start: at,
      durationSec,
      end: endOf(at, durationSec),
      fixed: false,
      itemType: 'media',
      mediaId: clip.assetId,
      mediaIn: timecode(from),
      mediaOut: timecode(to),
      mediaTitle: clip.title,
      description: '',
      repeat: false,
      featured: false,
    };
    const same = before.findIndex((i) => plays(i) === plays(item));
    return { ...item, id: same === -1 ? ulid() : before.splice(same, 1)[0]!.id };
  });
  return renumber([...withoutBulletin(reel, rundownId), live, ...clips]);
}

export const withoutBulletin = (reel: readonly ScheduleItem[], rundownId: string): ScheduleItem[] =>
  reel.filter((i) => i.id !== rundownId && i.parentItemId !== rundownId);

/** Why nothing may be put into this day, or taken from it. */
export function refusalBy(
  schedule: Schedule | undefined,
): EventPayloads['rundown.refused']['reason'] | undefined {
  if (schedule === undefined) return 'no-schedule';
  if (schedule.state === 'sending') return 'being-sent';
  return schedule.state === 'sent' ? 'sent' : undefined;
}
