import type {
  MediaRef,
  Paragraph,
  ParagraphKind,
  Story,
  StoryStatus,
  UpdateParagraph,
  UpdateStory,
} from '../core/generated/newsroom.types.ts';
import { instantAt, wallClock } from '../core/zoned.ts';
import type { EditorStore } from '../workbench/editor.store.ts';
import { latinDigits, lengthText, parseLength } from './rundown.model.ts';
import { formatTimecode, parseTimecode } from './shotlist.model.ts';

// A story and its script, as their editor holds them (EP-38.9): plain data and pure functions, so
// every rule here is tested without rendering anything.

export function openStory(editors: EditorStore, story: Pick<Story, 'id' | 'slug'>): void {
  editors.open({ type: 'story', resourceId: story.id, title: story.slug });
}

// --- where it stands (newsroom.md §3.1) -----------------------------------------------------------

export interface Move {
  readonly to: 'writing' | 'review' | 'ready';
  /** Going back says why. */
  readonly back: boolean;
}

/**
 * The moves this person is offered. UX only: Newsroom decides. Passing a story to Ready takes
 * `news:approve`, which does not include writing, and every other move `news:write`.
 */
export function movesOf(
  status: StoryStatus,
  may: { readonly write: boolean; readonly approve: boolean },
): readonly Move[] {
  const moves: Record<StoryStatus, readonly Move[]> = {
    assigned: [{ to: 'writing', back: false }],
    writing: [{ to: 'review', back: false }],
    review: [
      { to: 'ready', back: false },
      { to: 'writing', back: true },
    ],
    ready: [{ to: 'writing', back: true }],
    onair: [],
  };
  return moves[status].filter((m) => (m.to === 'ready' ? may.approve : may.write));
}

/** A script that passed review is closed, and one on air is too. */
export const scriptClosed = (status: StoryStatus): boolean =>
  status === 'ready' || status === 'onair';

// --- its details ----------------------------------------------------------------------------------

/** The details as they are typed. A moment is `YYYY-MM-DDTHH:MM` on this browser's clock. */
export interface StoryDraft {
  slug: string;
  title: string;
  estimate: string;
  assignee: string;
  role: string;
  dueAt: string;
  embargoUntil: string;
}

export type StoryField = keyof StoryDraft;

const momentText = (iso: string | undefined, zone: string): string => {
  const at = iso === undefined ? null : wallClock(iso, zone);
  return at ? `${at.date}T${at.time}` : '';
};

const momentOf = (text: string, zone: string): string | null => {
  const [date = '', time = ''] = text.split('T');
  return instantAt(date, time, zone);
};

export function storyDraftOf(s: Story, zone: string): StoryDraft {
  return {
    slug: s.slug,
    title: s.title ?? '',
    estimate: s.estDurationSec === undefined ? '' : lengthText(s.estDurationSec),
    assignee: s.assignee ?? '',
    role: s.assignedRole ?? '',
    dueAt: momentText(s.dueAt, zone),
    embargoUntil: momentText(s.embargoUntil, zone),
  };
}

export const sameStoryDraft = (a: StoryDraft, b: StoryDraft): boolean =>
  (Object.keys(a) as StoryField[]).every((f) => a[f] === b[f]);

/** The same details in two readings of a story: what moved between them was something else. */
export const sameStoryDetails = (a: Story, b: Story): boolean =>
  a.slug === b.slug &&
  a.title === b.title &&
  a.estDurationSec === b.estDurationSec &&
  a.assignee === b.assignee &&
  a.assignedRole === b.assignedRole &&
  a.dueAt === b.dueAt &&
  a.embargoUntil === b.embargoUntil;

/**
 * Only what differs from the story the form was filled from, an emptied field as `null`; or the
 * fields that cannot be read. What a person is on a story goes with them, so taking them off it says
 * nothing of their role: Newsroom drops it.
 */
export function storyChanges(
  base: Story,
  draft: StoryDraft,
  zone: string,
):
  { readonly changes: Omit<UpdateStory, 'version'> } | { readonly invalid: readonly StoryField[] } {
  const was = storyDraftOf(base, zone);
  const now: StoryDraft = {
    ...draft,
    slug: draft.slug.trim(),
    title: draft.title.trim(),
    estimate: draft.estimate.trim(),
    assignee: draft.assignee.trim(),
    role: draft.assignee.trim() === '' ? '' : draft.role.trim(),
  };
  const invalid: StoryField[] = [];
  const moved = (f: StoryField) => now[f] !== was[f];
  const moment = (f: 'dueAt' | 'embargoUntil') => {
    if (now[f] === '') return null;
    const at = momentOf(now[f], zone);
    if (at === null) invalid.push(f);
    return at;
  };
  if (now.slug === '') invalid.push('slug');
  const estimate = now.estimate === '' ? null : parseLength(now.estimate);
  if (now.estimate !== '' && estimate === null) invalid.push('estimate');
  const changes: Omit<UpdateStory, 'version'> = {
    ...(moved('slug') ? { slug: now.slug } : {}),
    ...(moved('title') ? { title: now.title || null } : {}),
    ...(moved('estimate') && estimate !== (base.estDurationSec ?? null)
      ? { estDurationSec: estimate }
      : {}),
    ...(moved('assignee') ? { assignee: now.assignee || null } : {}),
    ...(moved('role') && now.assignee !== '' ? { assignedRole: now.role || null } : {}),
    ...(moved('dueAt') ? { dueAt: moment('dueAt') } : {}),
    ...(moved('embargoUntil') ? { embargoUntil: moment('embargoUntil') } : {}),
  };
  return invalid.length > 0 ? { invalid } : { changes };
}

/** Newsroom's field names, and the control each is typed in. */
export const STORY_FIELD_OF: Readonly<Record<string, StoryField>> = {
  slug: 'slug',
  title: 'title',
  estDurationSec: 'estimate',
  assignee: 'assignee',
  assignedRole: 'role',
  dueAt: 'dueAt',
  embargoUntil: 'embargoUntil',
};

// --- a paragraph ------------------------------------------------------------------------------------

/** A paragraph as it is typed. Its in and out points are timecodes, kept as they were typed. */
export interface ParagraphDraft {
  readonly kind: ParagraphKind;
  readonly text: string;
  readonly presenterId: string;
  readonly assetId: string;
  readonly in: string;
  readonly out: string;
}

const timecode = (sec: number): string => formatTimecode(Math.round(sec * 1000));

export function paragraphDraftOf(p: Paragraph): ParagraphDraft {
  return {
    kind: p.kind,
    text: p.text,
    presenterId: p.presenterId ?? '',
    assetId: p.mediaRef?.assetId ?? '',
    in: p.mediaRef ? timecode(p.mediaRef.inSec) : '',
    out: p.mediaRef ? timecode(p.mediaRef.outSec) : '',
  };
}

/** What a clip plays when its media is chosen: all of it, as far as its length is known. */
export const wholeOf = (asset: {
  readonly id: string;
  readonly durationSec?: number;
}): Pick<ParagraphDraft, 'assetId' | 'in' | 'out'> => ({
  assetId: asset.id,
  in: timecode(0),
  out: asset.durationSec === undefined ? '' : timecode(asset.durationSec),
});

const FIELDS: readonly (keyof ParagraphDraft)[] = [
  'kind',
  'text',
  'presenterId',
  'assetId',
  'in',
  'out',
];
const differ = (a: ParagraphDraft, b: ParagraphDraft, fields: readonly (keyof ParagraphDraft)[]) =>
  fields.some((f) => a[f] !== b[f]);

export const sameParagraphDraft = (a: ParagraphDraft, b: ParagraphDraft): boolean =>
  !differ(a, b, FIELDS);

const secondsAt = (text: string): number | null => {
  const ms = parseTimecode(latinDigits(text));
  return ms === undefined ? null : ms / 1000;
};

/** What a clip plays; undefined without media, or while its points are not two moments in order. */
export function mediaRefOf(d: ParagraphDraft): MediaRef | undefined {
  const [inSec, outSec] = [secondsAt(d.in), secondsAt(d.out)];
  if (d.kind !== 'clip' || d.assetId === '' || inSec === null || outSec === null) return undefined;
  return outSec <= inSec ? undefined : { assetId: d.assetId, inSec, outSec };
}

/**
 * What of it changed, for Newsroom; or why it cannot be saved yet. What does not go with the kind
 * (a presenter on a clip, media on what is read) is not sent: Newsroom drops it with the kind.
 */
export function paragraphChanges(
  base: Paragraph,
  draft: ParagraphDraft,
):
  | { readonly changes: Omit<UpdateParagraph, 'version'> }
  | { readonly invalid: 'points' | 'order' } {
  const was = paragraphDraftOf(base);
  const changes: Omit<UpdateParagraph, 'version'> = {
    ...(draft.kind !== was.kind ? { kind: draft.kind } : {}),
    ...(draft.text !== was.text ? { text: draft.text } : {}),
  };
  if (draft.kind === 'read' && draft.presenterId !== was.presenterId) {
    changes.presenterId = draft.presenterId || null;
  }
  if (draft.kind === 'clip' && differ(draft, was, ['assetId', 'in', 'out'])) {
    const ref = mediaRefOf(draft);
    const old = base.mediaRef;
    if (draft.assetId === '') changes.mediaRef = null;
    else if (ref === undefined) {
      const typed = secondsAt(draft.in) !== null && secondsAt(draft.out) !== null;
      return { invalid: typed ? 'order' : 'points' };
    } else if (
      // The same moments typed another way (0:05 for 00:00:05.000) are no change.
      ref.assetId !== old?.assetId ||
      ref.inSec !== old.inSec ||
      ref.outSec !== old.outSec
    ) {
      changes.mediaRef = ref;
    }
  }
  return { changes };
}

/**
 * What was typed, over the paragraph as somebody else has left it meanwhile: both changes, where
 * they are to different things (one chose the presenter, the other wrote the text). Null where they
 * are to the same thing, which a person has to decide.
 */
export function overTheirs(
  base: Paragraph,
  theirs: Paragraph,
  mine: ParagraphDraft,
): ParagraphDraft | null {
  const was = paragraphDraftOf(base);
  const now = paragraphDraftOf(theirs);
  if (sameParagraphDraft(mine, now)) return now;
  // Of another kind, it is another paragraph: its parts mean something else.
  if (now.kind !== was.kind || mine.kind !== was.kind) return null;
  let both = now;
  for (const part of [['text'], ['presenterId'], ['assetId', 'in', 'out']] as const) {
    if (!differ(mine, was, part)) continue;
    if (differ(now, was, part) && differ(mine, now, part)) return null;
    both = { ...both, ...Object.fromEntries(part.map((f) => [f, mine[f]])) };
  }
  return both;
}

// --- how long it is (newsroom.md §6.4) --------------------------------------------------------------

const WORDS = new Intl.Segmenter('en', { granularity: 'word' });

/** Words as Newsroom counts them, by Unicode's rules. */
export const wordsIn = (text: string): number =>
  [...WORDS.segment(text)].filter((s) => s.isWordLike === true).length;

/** The seconds it takes as it is typed: what Newsroom will say once it is saved. */
export function secondsOf(draft: ParagraphDraft, readingSpeed: number): number {
  if (draft.kind === 'read') return (wordsIn(draft.text) * 60) / readingSpeed;
  const ref = mediaRefOf(draft);
  return ref === undefined ? 0 : ref.outSec - ref.inSec;
}
