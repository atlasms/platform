// A story: one item of news, in a rundown or in none (newsroom.md §3).

import { bodyOf, clearable, id, integer, required, text, versionOf } from './fields.ts';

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

export function parseCreateStory(value: unknown): { fields: StoryInput; rundownId?: string } {
  const b = bodyOf(value, ['slug', 'title', 'estDurationSec', 'rundownId']);
  const t = title(b['title']);
  const est = estDurationSec(b['estDurationSec']);
  const rundownId = id(b['rundownId'], 'rundownId');
  return {
    fields: {
      slug: required(slug(b['slug']), 'slug'),
      ...(t !== undefined ? { title: t } : {}),
      ...(est !== undefined ? { estDurationSec: est } : {}),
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
}

export function parseUpdateStory(value: unknown): StoryPatch {
  const b = bodyOf(value, ['version', 'slug', 'title', 'estDurationSec']);
  const patch = {
    slug: slug(b['slug']),
    title: clearable(b['title'], title),
    estDurationSec: clearable(b['estDurationSec'], estDurationSec),
  };
  return {
    version: versionOf(b['version']),
    ...(Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined)) as Omit<
      StoryPatch,
      'version'
    >),
  };
}
