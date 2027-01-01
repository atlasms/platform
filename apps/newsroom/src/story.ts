// A story: one item of news, in a rundown or in none (newsroom.md §3).

import { ValidationError } from '@atlas/service-kit';
import type { ClipIssue } from './media.ts';
import { bodyOf, clearable, id, instant, integer, required, text, versionOf } from './fields.ts';

export type StoryStatus = 'assigned' | 'writing' | 'review' | 'ready' | 'onair';
export const STORY_STATUSES: readonly StoryStatus[] = [
  'assigned',
  'writing',
  'review',
  'ready',
  'onair',
];

export interface Story {
  id: string;
  channelId: string;
  /** The rundown whose `orderedStoryIds` has it; absent when it is in none. */
  rundownId?: string;
  /** What the newsroom calls it. */
  slug: string;
  title?: string;
  status: StoryStatus;
  /** Why it was sent back, while it is Writing again. */
  statusReason?: string;
  /** Who has it: one person. */
  assignee?: string;
  /** What they are on it (reporter, editor, …); never without them. */
  assignedRole?: string;
  dueAt?: string;
  estDurationSec?: number;
  /** The wire item it was made from. */
  wireId?: string;
  /** Nothing of it airs before this. */
  embargoUntil?: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** The story in this rundown, or in none. */
export function inRundown(story: Story, rundownId: string | undefined): Story {
  const { rundownId: _was, ...rest } = story;
  void _was;
  return rundownId === undefined ? rest : { ...rest, rundownId };
}

export interface StoryInput {
  slug: string;
  title?: string;
  estDurationSec?: number;
  assignee?: string;
  assignedRole?: string;
  dueAt?: string;
  embargoUntil?: string;
}

/**
 * The moves a person makes (§3.1), and what each takes. What is not here is not a move: a story goes
 * on air with its rundown, by the clock, and nobody puts it there by hand.
 */
const MOVES: Readonly<
  Record<StoryStatus, Partial<Record<StoryStatus, { /** Going back says why. */ back: boolean }>>>
> = {
  assigned: { writing: { back: false } },
  writing: { review: { back: false } },
  review: { ready: { back: false }, writing: { back: true } },
  ready: { writing: { back: true } },
  onair: {},
};

export const moveOf = (from: StoryStatus, to: StoryStatus): { back: boolean } | undefined =>
  MOVES[from][to];

export interface StoryMove {
  version: number;
  to: 'writing' | 'review' | 'ready';
  reason?: string;
  /** The script that was read, by whoever passes the story to Ready. */
  scriptVersion?: number;
}

export type StoryView = Story & { durationSec?: number; issues?: ClipIssue[] };

/**
 * With how long it runs (its script, or the estimate while that has nothing to say) and the clips in
 * it that cannot air.
 */
export function storyView(
  s: Story,
  { scriptSec, issues }: { scriptSec?: number | undefined; issues?: ClipIssue[] | undefined } = {},
): StoryView {
  const durationSec = scriptSec ?? s.estDurationSec;
  return {
    ...s,
    ...(durationSec !== undefined ? { durationSec } : {}),
    ...(issues !== undefined ? { issues } : {}),
  };
}

export const slug = (v: unknown) => text(v, 'slug', 120);
export const title = (v: unknown) => text(v, 'title', 300);
export const estDurationSec = (v: unknown) => integer(v, 'estDurationSec', { min: 0, max: 86_400 });

const assignee = (v: unknown) => id(v, 'assignee');
const assignedRole = (v: unknown) => text(v, 'assignedRole', 60);
const dueAt = (v: unknown) => instant(v, 'dueAt');
const embargoUntil = (v: unknown) => instant(v, 'embargoUntil');

/** The fields that were sent. */
const sent = <T extends object>(fields: T): { [K in keyof T]?: Exclude<T[K], undefined> } =>
  Object.fromEntries(Object.entries(fields).filter(([, v]) => v !== undefined)) as {
    [K in keyof T]?: Exclude<T[K], undefined>;
  };

export function parseCreateStory(value: unknown): { fields: StoryInput; rundownId?: string } {
  const b = bodyOf(value, [
    'slug',
    'title',
    'estDurationSec',
    'rundownId',
    'assignee',
    'assignedRole',
    'dueAt',
    'embargoUntil',
  ]);
  const rundownId = id(b['rundownId'], 'rundownId');
  return {
    fields: {
      slug: required(slug(b['slug']), 'slug'),
      ...sent({
        title: title(b['title']),
        estDurationSec: estDurationSec(b['estDurationSec']),
        assignee: assignee(b['assignee']),
        assignedRole: assignedRole(b['assignedRole']),
        dueAt: dueAt(b['dueAt']),
        embargoUntil: embargoUntil(b['embargoUntil']),
      }),
    },
    ...(rundownId !== undefined ? { rundownId } : {}),
  };
}

export interface StoryPatch {
  version: number;
  slug?: string;
  /** `null` clears it. */
  title?: string | null;
  estDurationSec?: number | null;
  assignee?: string | null;
  assignedRole?: string | null;
  dueAt?: string | null;
  embargoUntil?: string | null;
}

export function parseUpdateStory(value: unknown): StoryPatch {
  const b = bodyOf(value, [
    'version',
    'slug',
    'title',
    'estDurationSec',
    'assignee',
    'assignedRole',
    'dueAt',
    'embargoUntil',
  ]);
  return {
    version: versionOf(b['version']),
    ...sent({
      slug: slug(b['slug']),
      title: clearable(b['title'], title),
      estDurationSec: clearable(b['estDurationSec'], estDurationSec),
      assignee: clearable(b['assignee'], assignee),
      assignedRole: clearable(b['assignedRole'], assignedRole),
      dueAt: clearable(b['dueAt'], dueAt),
      embargoUntil: clearable(b['embargoUntil'], embargoUntil),
    }),
  };
}

export function parseMoveStory(value: unknown): StoryMove {
  const b = bodyOf(value, ['version', 'to', 'reason', 'scriptVersion']);
  const to = b['to'];
  if (to !== 'writing' && to !== 'review' && to !== 'ready') {
    throw new ValidationError('to must be one of writing, review, ready');
  }
  const reason = text(b['reason'], 'reason', 1000);
  const scriptVersion = integer(b['scriptVersion'], 'scriptVersion', {
    min: 0,
    max: Number.MAX_SAFE_INTEGER,
  });
  if (scriptVersion !== undefined && to !== 'ready') {
    throw new ValidationError('scriptVersion is for passing a story to ready, and only then');
  }
  return {
    version: versionOf(b['version']),
    to,
    ...(reason !== undefined ? { reason } : {}),
    ...(scriptVersion !== undefined ? { scriptVersion } : {}),
  };
}
