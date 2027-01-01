// What the Newsroom keeps, as a port. Two adapters: Postgres in production, node:sqlite in tests,
// both held to store-conformance.ts.

import type { StoredSetting } from '@atlas/data';
import type { OutboxRecord } from '@atlas/messaging';
import type { MediaState } from './media.ts';
import type { After } from './page.ts';
import type { Rundown, RundownState } from './rundown.ts';
import type { Paragraph, Presence, Script, ScriptSize } from './script.ts';
import type { Story, StoryStatus } from './story.ts';
import type { RundownTemplate } from './template.ts';
import type { WireItem } from './wire.ts';

export interface RundownQuery {
  date?: string;
  state?: RundownState;
  /** The list is by slot, then id, latest first. */
  after?: After;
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

export interface WireQuery {
  /** One feed's. */
  source?: string;
  /** Text in the headline or the body, in any case. */
  q?: string;
  /** Only those no story was made from. */
  unused?: boolean;
  /** The list is by when each item is from, then id, latest first. */
  after?: After;
  limit: number;
}

/** A wire item, and the latest of its feed with the same `itemId` when that is another. */
export interface FoundWire {
  wire: WireItem;
  newerId?: string;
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
  /** Whether the story is still at this version. It stays there until this unit of work is over. */
  holdStory(id: string, version: number): Promise<boolean>;
  /** The script's order and version. Its paragraphs are rows of their own. */
  putScript(script: Script, ifVersion: number | undefined): Promise<boolean>;
  /** As `holdStory`; version 0 is a story that has no script. */
  holdScript(storyId: string, version: number): Promise<boolean>;
  /** With every paragraph. */
  deleteScript(storyId: string, ifVersion: number): Promise<boolean>;
  putParagraph(paragraph: Paragraph, ifVersion: number | undefined): Promise<boolean>;
  deleteParagraph(id: string, ifVersion: number): Promise<boolean>;
  /** `false` also where another template of the channel has its name (`nameKey`). */
  putTemplate(template: RundownTemplate, ifVersion: number | undefined): Promise<boolean>;
  deleteTemplate(id: string, ifVersion: number): Promise<boolean>;
  putWire(wire: WireItem, ifVersion: number | undefined): Promise<boolean>;
  /** Whether this message is new to us; marked with what it did, or not at all. */
  markSeen(messageId: string): Promise<boolean>;
  /** The record of an asset, kept from other writers until this unit of work is over. */
  mediaForUpdate(assetId: string): Promise<MediaState | undefined>;
  /** `false`: it was to be the first, and another was made meanwhile. */
  putMedia(state: MediaState, existed: boolean): Promise<boolean>;
  /** Over `ifVersion`, or a StaleSetting; the area's config version after it. */
  putSetting(row: StoredSetting, ifVersion: number | undefined): Promise<number>;
  enqueue(record: OutboxRecord): Promise<void>;
}

export interface NewsroomStore {
  /** Everything `fn` writes commits together, or nothing does. Never read back inside it. */
  transaction<T>(fn: (tx: NewsroomTx) => Promise<T>): Promise<T>;
  rundown(id: string): Promise<Rundown | undefined>;
  rundowns(channelId: string, query: RundownQuery): Promise<Rundown[]>;
  /** Those that exist, in no order. */
  rundownsById(ids: readonly string[]): Promise<Rundown[]>;
  /** Those whose bulletin is in this schedule: `ready` and `onair`. */
  rundownsPlacedIn(scheduleId: string): Promise<Rundown[]>;
  /** Those the clock has to move (`dueAt`) by then, the longest due first. */
  rundownsDue(by: string, limit: number): Promise<Rundown[]>;
  story(id: string): Promise<Story | undefined>;
  /** Those that exist, in no order. */
  storiesById(ids: readonly string[]): Promise<Story[]>;
  stories(channelId: string, query: StoryQuery): Promise<Story[]>;
  /** With its paragraphs in order, all of one moment; `undefined` when none was ever written. */
  script(storyId: string): Promise<Script | undefined>;
  /** The version of each of these stories' scripts that was ever written. */
  scriptVersions(storyIds: readonly string[]): Promise<Map<string, number>>;
  /** The words and clips of each of these stories that has a paragraph. */
  scriptSizes(storyIds: readonly string[]): Promise<Map<string, ScriptSize>>;
  /** These stories' clips, each story's in script order. */
  clips(storyIds: readonly string[]): Promise<Paragraph[]>;
  media(assetIds: readonly string[]): Promise<MediaState[]>;
  template(id: string): Promise<RundownTemplate | undefined>;
  /** The channel's, in no order. */
  templates(channelId: string): Promise<RundownTemplate[]>;
  wire(id: string): Promise<FoundWire | undefined>;
  wires(channelId: string, query: WireQuery): Promise<FoundWire[]>;
  /** Who said they are in this script since then. */
  present(storyId: string, since: string): Promise<Presence[]>;
  /** One open script's latest word, over its last; what anyone said before `since` is forgotten. */
  announce(channelId: string, storyId: string, here: Presence, since: string): Promise<void>;
  leave(storyId: string, userId: string, sessionId: string): Promise<void>;
  /** Newsroom's settings rows that reach a caller in this channel. */
  settings(filter: { channelId: string; userId?: string }): Promise<StoredSetting[]>;
  setting(key: string, level: string, scopeId: string): Promise<StoredSetting | undefined>;
  /** The sum of the rows' versions. */
  configVersion(): Promise<number>;
}

/**
 * What `q` is looked for in. Lowered here and not in SQL, where the two databases disagree about
 * every letter past ASCII.
 */
export const searchText = (...texts: (string | undefined)[]): string =>
  texts
    .filter((t) => t !== undefined)
    .join('\n')
    .toLowerCase();

/** A script from its row and its paragraphs' rows, which come in any order. */
export function scriptFrom(
  row: { storyId: string; channelId: string; version: number; paragraphIds: readonly string[] },
  paragraphs: readonly Paragraph[],
): Script {
  const byId = new Map(paragraphs.map((p) => [p.id, p]));
  const { paragraphIds, ...script } = row;
  return { ...script, paragraphs: paragraphIds.flatMap((id) => byId.get(id) ?? []) };
}

export type PresenceRow = {
  user_id: string;
  session_id: string;
  paragraph_id: string | null;
  at: string;
};

export const presenceOf = (r: PresenceRow): Presence => ({
  userId: r.user_id,
  sessionId: r.session_id,
  ...(r.paragraph_id !== null ? { paragraphId: r.paragraph_id } : {}),
  at: r.at,
});
