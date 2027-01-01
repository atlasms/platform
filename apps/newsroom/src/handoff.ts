// Handing a bulletin to Scheduling (newsroom.md §6.1): what is said of it, what stops it, and what has
// become of it since. Nothing here reads or writes; handoffs.ts does.

import { createHash } from 'node:crypto';
import type { EventPayloads } from '@atlas/contracts';
import type { ClipIssue, ClipIssueKind } from './media.ts';
import type { Rundown, RundownState } from './rundown.ts';
import { sizeOf, type Script } from './script.ts';
import type { Story, StoryStatus } from './story.ts';

type Placed = EventPayloads['rundown.placed'];
type Refused = EventPayloads['rundown.refused'];
type Schedule = Required<
  Pick<EventPayloads['schedule.updated'], 'scheduleId' | 'version' | 'liveItems'>
>;

/** Where the bulletin is in the program table. */
export interface Placement {
  /** The hand-off that put it there. */
  rundownVersion: number;
  scheduleId: string;
  /** The schedule's version that says so. What an older one says is from before. */
  scheduleVersion: number;
  start: string;
  end: string;
}

export interface Handoff {
  /** `removed`: it was placed, and someone took it out of the schedule. */
  state: 'sent' | 'placed' | 'refused' | 'removed';
  /** The rundown's version as it was handed over: which hand-off an answer is to. */
  rundownVersion: number;
  by: string;
  at: string;
  /** Of what was handed over, to know whether it is still that. */
  digest: string;
  answeredAt?: string;
  /** Why it was refused, and the broadcast day it is about. */
  reason?: Refused['reason'];
  date?: string;
  /** What the schedule has of it, also while a newer hand-off waits for its answer or was refused. */
  placed?: Placement;
}

/** `changed`: what is in the rundown now is not what was handed over. */
export type HandoffView = Omit<Handoff, 'digest' | 'placed'> & {
  placed?: Pick<Placement, 'scheduleId' | 'start' | 'end'>;
  changed?: boolean;
};

export function handoffView(handoff: Handoff, changed?: boolean): HandoffView {
  const { digest: _mark, placed, ...rest } = handoff;
  void _mark;
  const { scheduleId, start, end } = placed ?? {};
  return {
    ...rest,
    ...(scheduleId !== undefined && start !== undefined && end !== undefined
      ? { placed: { scheduleId, start, end } }
      : {}),
    ...(changed !== undefined ? { changed } : {}),
  };
}

// --- what is handed over ---------------------------------------------------------------------------

/** A story as it is to air: what it says, and which of its clips cannot. */
export interface Lined {
  story: Story;
  script: Script | undefined;
  issues: readonly ClipIssue[];
}

/** More than any bulletin plays: a bound on one message. */
export const MAX_CLIPS = 500;

export type HandedClip = EventPayloads['rundown.ready']['clips'][number];

/**
 * The clips in running order, each with how far into the bulletin it comes: the time it takes to read
 * and play what is before it. In whole milliseconds, which add up where fractions of a second drift.
 */
export function clipsIn(lineup: readonly Lined[], readingSpeed: number): HandedClip[] {
  const clips: HandedClip[] = [];
  let at = 0;
  for (const { story, script } of lineup) {
    const from = at;
    for (const p of script?.paragraphs ?? []) {
      const { words, clipSec } = sizeOf(p);
      if (p.mediaRef !== undefined) {
        clips.push({
          storyId: story.id,
          paragraphId: p.id,
          // The newsroom's own word for it. Who may read the asset's title is MAM's to say.
          title: story.slug,
          ...p.mediaRef,
          offsetSec: at / 1000,
        });
      }
      at += Math.round((words * 60_000) / readingSpeed + clipSec * 1000);
    }
    // As in the rundown's own timing: the estimate, while its script has nothing to say.
    if (at === from) at += (story.estDurationSec ?? 0) * 1000;
  }
  return clips;
}

/** What is handed over, in short: the slot, the order, and each script by the version of it. */
export function digestOf(
  { title, date, slotStart, plannedSec }: Rundown,
  stories: readonly Story[],
  scripts: ReadonlyMap<string, number>,
): string {
  const lines = stories.map((s) => [
    s.id,
    s.slug,
    s.status,
    s.estDurationSec ?? null,
    scripts.get(s.id) ?? 0,
  ]);
  return createHash('sha256')
    .update(JSON.stringify([title, date, slotStart, plannedSec, lines]))
    .digest('base64url');
}

// --- what stops it ---------------------------------------------------------------------------------

export type HandoffProblem =
  | { kind: 'no-stories' }
  | { kind: 'too-many-clips'; most: number }
  | { kind: 'not-ready'; storyId: string; status: StoryStatus }
  | { kind: 'embargoed'; storyId: string; embargoUntil: string }
  | { kind: 'clip'; storyId: string; issue: ClipIssue }
  | { kind: 'past-slot'; storyId: string; paragraphId: string };

/** Everything that stops this bulletin from being handed over, in running order. */
export function problemsOf(
  { slotStart, plannedSec }: Rundown,
  lineup: readonly Lined[],
  clips: readonly HandedClip[],
): HandoffProblem[] {
  if (lineup.length === 0) return [{ kind: 'no-stories' }];
  const late = clips.filter(
    (c) => Math.round((c.offsetSec + c.outSec - c.inSec) * 1000) > plannedSec * 1000,
  );
  return [
    ...(clips.length > MAX_CLIPS ? [{ kind: 'too-many-clips', most: MAX_CLIPS } as const] : []),
    ...lineup.flatMap(({ story, issues }): HandoffProblem[] => {
      const storyId = story.id;
      const { status, embargoUntil } = story;
      return [
        ...(status !== 'ready' ? [{ kind: 'not-ready', storyId, status } as const] : []),
        ...(embargoUntil !== undefined && Date.parse(embargoUntil) > Date.parse(slotStart)
          ? [{ kind: 'embargoed', storyId, embargoUntil } as const]
          : []),
        ...issues.map((issue) => ({ kind: 'clip', storyId, issue }) as const),
        // Scheduling would place it outside its bulletin, where its own check refuses the whole day.
        ...late
          .filter((c) => c.storyId === storyId)
          .map(({ paragraphId }) => ({ kind: 'past-slot', storyId, paragraphId }) as const),
      ];
    }),
  ];
}

const CLIP_WORDS: Record<ClipIssueKind, string> = {
  'no-media': 'has a clip with no media',
  'not-approved': 'has a clip that is not approved',
  rejected: 'has a clip that was rejected',
  expired: 'has a clip whose approval has expired',
  expires: 'has a clip whose approval ends before the slot does',
  deleted: 'has a clip that was deleted',
  'too-long': 'has a clip that runs past the end of its media',
};

export function inWords(problem: HandoffProblem, slugOf: (storyId: string) => string): string {
  switch (problem.kind) {
    case 'no-stories':
      return 'there is no story in it';
    case 'too-many-clips':
      return `it plays more than ${problem.most} clips`;
    case 'not-ready':
      return `${slugOf(problem.storyId)} is ${problem.status} and not ready`;
    case 'embargoed':
      return `${slugOf(problem.storyId)} is under an embargo until ${problem.embargoUntil}`;
    case 'clip':
      return `${slugOf(problem.storyId)} ${CLIP_WORDS[problem.issue.kind]}`;
    case 'past-slot':
      return `${slugOf(problem.storyId)} has a clip that would end after the slot does`;
  }
}

// --- what becomes of it ----------------------------------------------------------------------------

/** On its way to Scheduling or there, it is Ready. With nothing of it there, it is a draft again. */
const stateWith = ({ state, placed }: Handoff): RundownState =>
  state === 'sent' || placed !== undefined ? 'ready' : 'draft';

/** The rundown's fields with this hand-off; on air and after it, the state is the clock's. */
const having = (r: Rundown, handoff: Handoff): Partial<Rundown> => ({
  handoff,
  ...(r.state === 'draft' || r.state === 'ready' ? { state: stateWith(handoff) } : {}),
});

/** As `version` of the rundown, by this person. What an earlier hand-off placed is there still. */
export function handedOver(
  r: Rundown,
  { by, at, digest }: Pick<Handoff, 'by' | 'at' | 'digest'>,
): Partial<Rundown> {
  const placed = r.handoff?.placed;
  return having(r, {
    state: 'sent',
    rundownVersion: r.version + 1,
    by,
    at,
    digest,
    ...(placed !== undefined ? { placed } : {}),
  });
}

/**
 * After Scheduling placed it; `undefined` when that says nothing new. An answer to an earlier hand-off
 * is still true of the schedule, and leaves the newer one waiting for its own.
 */
export function afterPlaced(r: Rundown, event: Placed): Partial<Rundown> | undefined {
  const { handoff } = r;
  const { rundownVersion, scheduleId, scheduleVersion, start, end } = event;
  if (handoff === undefined || rundownVersion > handoff.rundownVersion) return undefined;
  if (rundownVersion <= (handoff.placed?.rundownVersion ?? 0)) return undefined;
  const answers = handoff.state === 'sent' && handoff.rundownVersion === rundownVersion;
  return having(r, {
    ...handoff,
    ...(answers ? { state: 'placed', answeredAt: event.at } : {}),
    placed: { rundownVersion, scheduleId, scheduleVersion, start, end },
  });
}

export function afterRefused(r: Rundown, event: Refused): Partial<Rundown> | undefined {
  const { handoff } = r;
  if (handoff?.state !== 'sent' || handoff.rundownVersion !== event.rundownVersion)
    return undefined;
  const { reason, date, at } = event;
  return having(r, { ...handoff, state: 'refused', answeredAt: at, reason, date });
}

/**
 * After a change of the schedule it is in, made there by hand: the bulletin has other times, or is
 * gone. Once it is on air, its being taken out changes nothing.
 */
export function afterSchedule(r: Rundown, event: Schedule): Partial<Rundown> | undefined {
  const { handoff } = r;
  const was = handoff?.placed;
  if (handoff === undefined || was?.scheduleId !== event.scheduleId) return undefined;
  if (event.version <= was.scheduleVersion) return undefined;
  const item = event.liveItems.find((i) => i.itemId === r.id);
  if (item === undefined) {
    if (r.state !== 'ready') return undefined;
    const { placed: _gone, ...rest } = handoff;
    void _gone;
    return having(r, { ...rest, state: rest.state === 'sent' ? 'sent' : 'removed' });
  }
  const { start, end } = item;
  const same = (a: string, b: string) => Date.parse(a) === Date.parse(b);
  if (same(start, was.start) && same(end, was.end)) return undefined;
  return having(r, { ...handoff, placed: { ...was, scheduleVersion: event.version, start, end } });
}

/** When the clock next moves it: on air when its item starts, done when that ends. */
export function dueAt({ state, handoff }: Rundown): string | undefined {
  if (state === 'ready') return handoff?.placed?.start;
  return state === 'onair' ? handoff?.placed?.end : undefined;
}
