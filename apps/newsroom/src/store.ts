// What the Newsroom keeps, as a port. Two adapters: Postgres in production, node:sqlite in tests,
// both held to store-conformance.ts.

import type { OutboxRecord } from '@atlas/messaging';
import type { Rundown, RundownState } from './rundown.ts';
import type { Story, StoryStatus } from './story.ts';

export interface RundownQuery {
  date?: string;
  state?: RundownState;
  /** The last row of the page before: the list is by slot, then id, latest first. */
  after?: { slotStart: string; id: string };
  limit: number;
}

export interface StoryQuery {
  /** `null` for the stories in no rundown. */
  rundownId?: string | null;
  status?: StoryStatus;
  assignee?: string;
  /** Text in the slug or the title, in any case. */
  q?: string;
  after?: string;
  limit: number;
}

/**
 * One unit of work. Every write takes the version it was made over: `undefined` creates a row, and
 * a number replaces the row only while it is still at that version. `false` says it was not, and
 * nothing was written.
 */
export interface NewsroomTx {
  putRundown(rundown: Rundown, ifVersion: number | undefined): Promise<boolean>;
  deleteRundown(id: string, ifVersion: number): Promise<boolean>;
  putStory(story: Story, ifVersion: number | undefined): Promise<boolean>;
  deleteStory(id: string, ifVersion: number): Promise<boolean>;
  enqueue(record: OutboxRecord): Promise<void>;
}

export interface NewsroomStore {
  /** Everything `fn` writes commits together, or nothing does. Never read back inside it. */
  transaction<T>(fn: (tx: NewsroomTx) => Promise<T>): Promise<T>;
  rundown(id: string): Promise<Rundown | undefined>;
  rundowns(channelId: string, query: RundownQuery): Promise<Rundown[]>;
  story(id: string): Promise<Story | undefined>;
  /** Those that exist, in no order. */
  storiesById(ids: readonly string[]): Promise<Story[]>;
  stories(channelId: string, query: StoryQuery): Promise<Story[]>;
}

/**
 * What `q` is looked for in. Lowered here and not in SQL, where the two databases disagree about
 * every letter past ASCII.
 */
export const searchText = (s: Story): string => `${s.slug}\n${s.title ?? ''}`.toLowerCase();
