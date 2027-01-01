// A rundown: one bulletin's running order (newsroom.md §3).
//
// `orderedStoryIds` IS the running order, and a story's `rundownId` says the same from its side. The
// service writes both in one transaction and never one alone.

import { Conflict, ValidationError } from '@atlas/service-kit';
import { bodyOf, day, id, instant, integer, required, text, versionOf } from './fields.ts';
import type { Handoff } from './handoff.ts';
import type { StoryView } from './story.ts';

export type RundownState = 'draft' | 'ready' | 'onair' | 'done';
export const RUNDOWN_STATES: readonly RundownState[] = ['draft', 'ready', 'onair', 'done'];

/** More stories than any bulletin has: a bound on a row, and on what one reorder may touch. */
export const MAX_STORIES = 200;
const DAY_SEC = 86_400;

export interface Rundown {
  id: string;
  channelId: string;
  title: string;
  /** The broadcast day. A slot after midnight may belong to the day before. */
  date: string;
  slotStart: string;
  plannedSec: number;
  state: RundownState;
  orderedStoryIds: string[];
  /** The last time it was handed to Scheduling, and what became of that. */
  handoff?: Handoff;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** The rundown against its slot (§6.4). */
export interface Timing {
  plannedSec: number;
  totalSec: number;
  differenceSec: number;
  untimedStories: number;
}

export interface RundownInput {
  title: string;
  date: string;
  slotStart: string;
  plannedSec: number;
}

/** On air or done, it is what aired: nothing about it changes any more (§3.2). */
export const isOpen = (r: Rundown): boolean => r.state === 'draft' || r.state === 'ready';

export function mustBeOpen(r: Rundown): void {
  if (!isOpen(r)) {
    throw new Conflict(`rundown ${r.title} ${r.state === 'onair' ? 'is on air' : 'has aired'}`);
  }
}

export const slotEnd = (r: Pick<Rundown, 'slotStart' | 'plannedSec'>): Date =>
  new Date(Date.parse(r.slotStart) + r.plannedSec * 1000);

export function timingOf(rundown: Rundown, stories: readonly StoryView[]): Timing {
  const lengths = stories.map((s) => s.durationSec);
  // To a tenth, as each length is: tenths added as binary fractions drift.
  const tenths = (n: number) => Math.round(n * 10) / 10;
  const totalSec = tenths(lengths.reduce<number>((sum, n) => sum + (n ?? 0), 0));
  return {
    plannedSec: rundown.plannedSec,
    totalSec,
    differenceSec: tenths(totalSec - rundown.plannedSec),
    // Left out of the total and counted here: a bulletin that "fits" because half of it has no
    // length yet does not fit.
    untimedStories: lengths.filter((n) => n === undefined).length,
  };
}

const HOUR_MS = 3_600_000;

/**
 * A slot belongs to its broadcast day: in some zone, and with a day that may start as late as the
 * next morning. Wide on purpose; what it catches is a slot left on last week's date, which would be
 * handed to the wrong day's schedule.
 */
export function checkSlot({ date, slotStart }: Pick<Rundown, 'date' | 'slotStart'>): void {
  const midnight = Date.parse(`${date}T00:00:00Z`);
  const at = Date.parse(slotStart);
  if (at < midnight - 14 * HOUR_MS || at >= midnight + 48 * HOUR_MS) {
    throw new ValidationError(`slotStart ${slotStart} is not on ${date}`);
  }
}

const title = (v: unknown) => text(v, 'title', 200);
const plannedSec = (v: unknown) => integer(v, 'plannedSec', { min: 1, max: DAY_SEC });

export function parseCreateRundown(value: unknown): RundownInput {
  const b = bodyOf(value, ['title', 'date', 'slotStart', 'plannedSec']);
  const input = {
    title: required(title(b['title']), 'title'),
    date: required(day(b['date'], 'date'), 'date'),
    slotStart: required(instant(b['slotStart'], 'slotStart'), 'slotStart'),
    plannedSec: required(plannedSec(b['plannedSec']), 'plannedSec'),
  };
  checkSlot(input);
  return input;
}

export interface RundownPatch {
  version: number;
  fields: Partial<RundownInput>;
}

export function parseUpdateRundown(value: unknown): RundownPatch {
  const b = bodyOf(value, ['version', 'title', 'date', 'slotStart', 'plannedSec']);
  const fields = {
    title: title(b['title']),
    date: day(b['date'], 'date'),
    slotStart: instant(b['slotStart'], 'slotStart'),
    plannedSec: plannedSec(b['plannedSec']),
  };
  return {
    version: versionOf(b['version']),
    fields: Object.fromEntries(
      Object.entries(fields).filter(([, v]) => v !== undefined),
    ) as Partial<RundownInput>,
  };
}

export interface RundownOrder {
  version: number;
  orderedStoryIds: string[];
}

export function parseOrderRundown(value: unknown): RundownOrder {
  const b = bodyOf(value, ['version', 'orderedStoryIds']);
  const ids = b['orderedStoryIds'];
  if (!Array.isArray(ids)) throw new ValidationError('orderedStoryIds must be a list of story ids');
  if (ids.length > MAX_STORIES) {
    throw new ValidationError(`a rundown has at most ${MAX_STORIES} stories`);
  }
  const orderedStoryIds = ids.map((v, i) =>
    required(id(v, `orderedStoryIds[${i}]`), `orderedStoryIds[${i}]`),
  );
  const twice = orderedStoryIds.find((s, i) => orderedStoryIds.indexOf(s) !== i);
  if (twice !== undefined) throw new ValidationError(`story ${twice} is in the order twice`);
  return { version: versionOf(b['version']), orderedStoryIds };
}
