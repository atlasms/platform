import { formatWhen } from '../core/format.ts';
import type {
  ClipIssue,
  HandoffProblem,
  Rundown,
  Story,
  UpdateRundown,
} from '../core/generated/newsroom.types.ts';
import type { EditorStore } from '../workbench/editor.store.ts';
import { addDays, daysBetween, instantAt, wallClock } from '../core/zoned.ts';

/**
 * A rundown, as its editor holds it (EP-38.8): plain data and pure functions, so every rule here is
 * tested without rendering anything.
 *
 * Two kinds of change are kept apart, because two people make them at once. The DETAILS (title,
 * day, slot, length) are a form, saved with a button over the version they were read at. The
 * RUNNING ORDER is saved as it is changed, as an operation on the order rather than as a list: when
 * somebody else changed the order first, the operation is put to the new order, so both changes
 * stand.
 */

/**
 * What its tab is called: a bulletin has one name every day, so the day is part of it. The name is
 * isolated (U+2068 … U+2069): a Latin one would take the day's number after it into its own
 * direction, and a Persian page would read "11 · News at six Dey".
 */
export const rundownTitle = (r: Pick<Rundown, 'title' | 'date'>, locale: string): string =>
  `\u2068${r.title}\u2069 · ${formatWhen(locale, r.date, 'dayMonth')}`;

export function openRundown(
  editors: EditorStore,
  r: Pick<Rundown, 'id' | 'title' | 'date'>,
  locale: string,
): void {
  editors.open({ type: 'rundown', resourceId: r.id, title: rundownTitle(r, locale) });
}

// --- lengths ------------------------------------------------------------------------------------

/** Seconds as `28:15`, or `1:02:30` from an hour up: a timecode, the same in every language. */
export function lengthText(seconds: number): string {
  const all = Math.max(0, Math.round(seconds));
  const h = Math.floor(all / 3600);
  const m = Math.floor((all % 3600) / 60);
  const s = String(all % 60).padStart(2, '0');
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${s}` : `${m}:${s}`;
}

/** Digits as a Persian or an Arabic keyboard types them, as the Latin ones they stand for. */
export const latinDigits = (text: string): string =>
  text
    .replace(/[\u06F0-\u06F9]/g, (d) => String(d.charCodeAt(0) - 0x06f0))
    .replace(/[\u0660-\u0669]/g, (d) => String(d.charCodeAt(0) - 0x0660));

/**
 * What a person types for a length: `1:30` is a minute and a half, `1:02:30` an hour and more, and
 * a bare number is minutes. Null when it is none of these.
 */
export function parseLength(text: string): number | null {
  const t = latinDigits(text.trim());
  if (/^\d{1,4}$/.test(t)) return Number(t) * 60;
  const m = /^(?:(\d{1,2}):)?(\d{1,3}):([0-5]\d)$/.exec(t);
  if (!m) return null;
  const minutes = Number(m[2]);
  if (m[1] !== undefined && minutes > 59) return null;
  return Number(m[1] ?? 0) * 3600 + minutes * 60 + Number(m[3]);
}

// --- the running order --------------------------------------------------------------------------

/** A change of the running order, as what was done: it can be put to an order that changed meanwhile. */
export type OrderChange = (ids: readonly string[]) => readonly string[];

/**
 * Move a story, or bring one in, to right after `after` (null is the first place). Where `after`
 * has left the order meanwhile, it goes to the place it was given by number.
 */
export function putAfter(id: string, after: string | null, index: number): OrderChange {
  return (ids) => {
    const rest = ids.filter((x) => x !== id);
    const at = after === null ? 0 : rest.indexOf(after) + 1;
    const place = after !== null && at === 0 ? Math.min(index, rest.length) : at;
    return [...rest.slice(0, place), id, ...rest.slice(place)];
  };
}

/** The story at the end of the order; where it is already in it, nothing. */
export const putLast =
  (id: string): OrderChange =>
  (ids) =>
    ids.includes(id) ? ids : [...ids, id];

export const takeOut =
  (id: string): OrderChange =>
  (ids) =>
    ids.filter((x) => x !== id);

/** The change that moves `id` to place `to` (counted from 0) of the order on screen; null for none. */
export function moveWithin(ids: readonly string[], id: string, to: number): OrderChange | null {
  const from = ids.indexOf(id);
  const place = Math.max(0, Math.min(to, ids.length - 1));
  if (from === -1 || from === place) return null;
  const rest = ids.filter((x) => x !== id);
  return putAfter(id, place === 0 ? null : (rest[place - 1] ?? null), place);
}

export const sameOrder = (a: readonly string[], b: readonly string[]): boolean =>
  a.length === b.length && a.every((id, i) => id === b[i]);

/** The stories in this order; one the rundown does not know yet is left out until it is read again. */
export function inOrder(stories: readonly Story[], ids: readonly string[]): Story[] {
  const byId = new Map(stories.map((s) => [s.id, s]));
  return ids.flatMap((id) => byId.get(id) ?? []);
}

/** When each story begins, and whether that is known: after one with no length, it is a guess. */
export interface StoryStart {
  readonly at: string;
  readonly sure: boolean;
}

export function startsOf(stories: readonly Story[], slotStart: string): StoryStart[] {
  let at = Date.parse(slotStart);
  let sure = true;
  return stories.map((s) => {
    const start = { at: new Date(at).toISOString(), sure };
    if (s.durationSec === undefined) sure = false;
    else at += s.durationSec * 1000;
    return start;
  });
}

/** The reasons a story's clips cannot air, each once: a story with four unapproved clips has one. */
export const issueKinds = (story: Story): ClipIssue['kind'][] => [
  ...new Set((story.issues ?? []).map((i) => i.kind)),
];

/**
 * Whether a problem that kept the bulletin out of the schedule is still there, by the stories as
 * they are now. Making a story ready, or approving its clip, changes the story and not the rundown,
 * so the list a refusal gave is checked against them: it shrinks as people work through it.
 */
export function stillStands(problem: HandoffProblem, stories: readonly Story[]): boolean {
  if (problem.storyId === undefined) return true;
  const story = stories.find((s) => s.id === problem.storyId);
  if (!story) return false;
  switch (problem.kind) {
    case 'not-ready':
      return story.status !== 'ready';
    case 'embargoed':
      return story.embargoUntil === problem.embargoUntil;
    case 'clip':
      return (story.issues ?? []).some(
        (i) => i.kind === problem.issue?.kind && i.paragraphId === problem.issue.paragraphId,
      );
    default:
      return true;
  }
}

// --- the details --------------------------------------------------------------------------------

/** The details as they are typed. The slot is a time on the clock of `zone`. */
export interface RundownDraft {
  title: string;
  /** The broadcast day, `YYYY-MM-DD`. */
  date: string;
  /** `HH:MM`. */
  time: string;
  /** How many days after the broadcast day the slot starts: 1 for a bulletin after midnight. */
  days: number;
  /** As {@link parseLength} reads it. */
  length: string;
}

export type DraftField = 'title' | 'date' | 'time' | 'length';

type Details = Pick<Rundown, 'title' | 'date' | 'slotStart' | 'plannedSec'>;

export function draftOf(r: Details, zone: string): RundownDraft {
  const slot = wallClock(r.slotStart, zone);
  return {
    title: r.title,
    date: r.date,
    time: slot?.time ?? '',
    days: slot ? daysBetween(r.date, slot.date) : 0,
    length: lengthText(r.plannedSec),
  };
}

/** The instant the slot starts, or null while the day or the time is not one. */
export function slotOf(draft: Pick<RundownDraft, 'date' | 'time' | 'days'>, zone: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.date)) return null;
  return instantAt(addDays(draft.date, draft.days), draft.time, zone);
}

/**
 * The details a draft stands for, or the fields that keep it from being any. `base` is the rundown
 * the draft was filled from: a slot nobody touched is that one's, to the second, whatever the form
 * could show of it.
 */
export function detailsOf(
  draft: RundownDraft,
  zone: string,
  base?: Details,
): { readonly details: Details } | { readonly missing: readonly DraftField[] } {
  const title = draft.title.trim();
  const was = base ? draftOf(base, zone) : undefined;
  const sameSlot =
    was !== undefined &&
    was.date === draft.date &&
    was.time === draft.time &&
    was.days === draft.days;
  const slotStart = base && sameSlot ? base.slotStart : slotOf(draft, zone);
  const plannedSec = parseLength(draft.length);
  const missing: DraftField[] = [];
  if (title === '') missing.push('title');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(draft.date)) missing.push('date');
  else if (slotStart === null) missing.push('time');
  if (plannedSec === null || plannedSec === 0) missing.push('length');
  if (missing.length > 0 || slotStart === null || plannedSec === null) return { missing };
  return { details: { title, date: draft.date, slotStart, plannedSec } };
}

/** Only what differs from the rundown the form was filled from, so a save never undoes another's. */
export function changedDetails(before: Details, after: Details): Omit<UpdateRundown, 'version'> {
  return {
    ...(after.title !== before.title ? { title: after.title } : {}),
    ...(after.date !== before.date ? { date: after.date } : {}),
    ...(Date.parse(after.slotStart) !== Date.parse(before.slotStart)
      ? { slotStart: after.slotStart }
      : {}),
    ...(after.plannedSec !== before.plannedSec ? { plannedSec: after.plannedSec } : {}),
  };
}

/** Two readings of a rundown say the same in the form: what moved between them was the order. */
export const sameDetails = (a: Details, b: Details): boolean =>
  Object.keys(changedDetails(a, b)).length === 0;

/** Newsroom's field names, and the control each is typed in. */
export const FIELD_OF: Readonly<Record<string, DraftField>> = {
  title: 'title',
  date: 'date',
  slotStart: 'time',
  plannedSec: 'length',
};
