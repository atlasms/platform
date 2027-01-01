// A story: one item of news, in a rundown or in none (newsroom.md §3).

import { ValidationError } from '@atlas/service-kit';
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
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoryInput {
  slug: string;
  title?: string;
  estDurationSec?: number;
  assignee?: string;
  assignedRole?: string;
  dueAt?: string;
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
}

/** How long it runs: the estimate, until it has a script (EP-38.3). */
export const lengthOf = (s: Story): number | undefined => s.estDurationSec;

/** The story as the API serves it: the row, and what is worked out from it. */
export function storyView(s: Story): Story & { durationSec?: number } {
  const durationSec = lengthOf(s);
  return { ...s, ...(durationSec !== undefined ? { durationSec } : {}) };
}

const slug = (v: unknown) => text(v, 'slug', 120);
const title = (v: unknown) => text(v, 'title', 300);
const estDurationSec = (v: unknown) => integer(v, 'estDurationSec', { min: 0, max: 86_400 });

const assignee = (v: unknown) => id(v, 'assignee');
const assignedRole = (v: unknown) => text(v, 'assignedRole', 60);
const dueAt = (v: unknown) => instant(v, 'dueAt');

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
    }),
  };
}

export function parseMoveStory(value: unknown): StoryMove {
  const b = bodyOf(value, ['version', 'to', 'reason']);
  const to = b['to'];
  if (to !== 'writing' && to !== 'review' && to !== 'ready') {
    throw new ValidationError('to must be one of writing, review, ready');
  }
  const reason = text(b['reason'], 'reason', 1000);
  return { version: versionOf(b['version']), to, ...(reason !== undefined ? { reason } : {}) };
}
