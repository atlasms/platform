// GENERATED FROM docs/architecture/openapi/newsroom.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: Newsroom's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

export type Ulid = string;

export interface AtVersion {
  /** The version that was read. */
  version: number;
}

/** Tier 0 — draft is being made, ready was handed to Scheduling, on air and done follow the clock (newsroom.md §3.2). */
export type RundownState = 'draft' | 'ready' | 'onair' | 'done';

/** Tier 0 — the story's state machine (newsroom.md §3.1). */
export type StoryStatus = 'assigned' | 'writing' | 'review' | 'ready' | 'onair';

/** One bulletin's running order. */
export interface Rundown {
  id: Ulid;
  channelId: string;
  title: string;
  /** The broadcast day it belongs to; a slot after midnight may belong to the day before. */
  date: string;
  slotStart: string;
  /** The slot's length. */
  plannedSec: number;
  state: RundownState;
  /** The running order. */
  orderedStoryIds: Ulid[];
  templateId?: Ulid;
  handoff?: Handoff;
  /** The audit revision and the compare-and-set token. */
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

/** The last hand-off to Scheduling and what became of it (EP-38.6). */
export interface Handoff {
  /** removed - it was placed, and someone took the bulletin out of the schedule. */
  state: 'sent' | 'placed' | 'refused' | 'removed';
  /** The rundown's version as it was handed over. */
  rundownVersion: number;
  by: string;
  at: string;
  answeredAt?: string;
  /** With refused - there is no schedule for the day, or it is being sent to the control room, or was sent. */
  reason?: 'no-schedule' | 'being-sent' | 'sent';
  /** With refused - the broadcast day whose schedule it is about. */
  date?: string;
  placed?: Placement;
  /** What is in the rundown now is not what was handed over: hand it over again. Worked out for one rundown that is ready, never in a list. */
  changed?: boolean;
}

/** Where the bulletin is in the schedule, also while a newer hand-off waits for its answer or was refused. It follows what is done to it there by hand. */
export interface Placement {
  scheduleId: Ulid;
  start: string;
  end: string;
}

/** One reason a rundown cannot be handed over (EP-38.6). */
export interface HandoffProblem {
  kind: 'no-stories' | 'too-many-clips' | 'not-ready' | 'embargoed' | 'clip' | 'past-slot';
  storyId?: Ulid;
  /** With not-ready. */
  status?: StoryStatus;
  /** With embargoed. */
  embargoUntil?: string;
  /** With clip. */
  issue?: ClipIssue;
  /** With past-slot - the clip that would end after the slot does. */
  paragraphId?: Ulid;
  /** With too-many-clips. */
  most?: number;
}

/** The rundown against its slot (newsroom.md §6.4). */
export interface Timing {
  plannedSec: number;
  /** The stories' lengths together. */
  totalSec: number;
  /** totalSec less plannedSec: above zero is too long, below is short. */
  differenceSec: number;
  /** Stories with no length yet: totalSec leaves them out. */
  untimedStories: number;
}

export type RundownDetail = Rundown & { stories: Story[]; timing: Timing };

export interface RundownPage {
  items: Rundown[];
  nextCursor?: string;
}

/** Without a template, `title`, `slotStart` and `plannedSec` are required. */
export interface CreateRundown {
  templateId?: Ulid;
  title?: string;
  date: string;
  slotStart?: string;
  plannedSec?: number;
}

export interface UpdateRundown {
  version: number;
  title?: string;
  date?: string;
  slotStart?: string;
  plannedSec?: number;
}

export interface OrderRundown {
  version: number;
  orderedStoryIds: Ulid[];
}

/** One item of news. */
export interface Story {
  id: Ulid;
  channelId: string;
  /** The rundown it is in; absent when it is in none. */
  rundownId?: Ulid;
  /** What the newsroom calls it. */
  slug: string;
  title?: string;
  status: StoryStatus;
  /** Why it was sent back, while it is Writing again (EP-38.2). */
  statusReason?: string;
  /** The person who has it (EP-38.2). */
  assignee?: string;
  /** What they are on it: reporter, editor, producer. */
  assignedRole?: string;
  dueAt?: string;
  /** How long it is meant to be. */
  estDurationSec?: number;
  /** Read-only: the length of its script, or the estimate while it has none. Absent when neither is known. */
  durationSec?: number;
  /** Read-only: its clips that cannot air, in script order. In a rundown they are judged by the end of its slot, otherwise by now. Absent when every clip can. */
  issues?: ClipIssue[];
  /** The wire item it was made from (EP-38.5). */
  wireId?: Ulid;
  /** Nothing of it airs before this. Carried from its wire item, or set by hand. */
  embargoUntil?: string;
  /** The audit revision and the compare-and-set token. */
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface StoryPage {
  items: Story[];
  nextCursor?: Ulid;
}

export interface CreateStory {
  slug: string;
  title?: string;
  estDurationSec?: number;
  /** Put at the end of this rundown. */
  rundownId?: Ulid;
  assignee?: string;
  assignedRole?: string;
  dueAt?: string;
  embargoUntil?: string;
}

/** A field left out stays; `null` clears one that may be absent. */
export interface UpdateStory {
  version: number;
  slug?: string;
  title?: string | null;
  estDurationSec?: number | null;
  assignee?: string | null;
  assignedRole?: string | null;
  dueAt?: string | null;
  /** The agency moved it or lifted it. */
  embargoUntil?: string | null;
}

export interface MoveStory {
  version: number;
  to: 'writing' | 'review' | 'ready';
  /** Required to go back to Writing. */
  reason?: string;
  /** To ready only, and required there once the story has a script: the version that was read. A script changed since is a 409. */
  scriptVersion?: number;
}

/** Tier 0 — `read` is spoken and timed by its words, `clip` plays media, `note` is for the gallery and never airs. */
export type ParagraphKind = 'read' | 'clip' | 'note';

/** A clip's media and the part of it that plays. */
export interface MediaRef {
  assetId: Ulid;
  inSec: number;
  /** After inSec. */
  outSec: number;
}

/** Why a clip cannot air, from what MAM has announced of its media (EP-38.4). */
export interface ClipIssue {
  paragraphId: Ulid;
  /** Tier 0 — no-media: none chosen yet. not-approved: no approval in this channel. rejected, deleted: as MAM said. expired: the approval has lapsed. expires: it lapses before the rundown's slot ends. too-long: the out point is past the media's end. */
  kind: 'no-media' | 'not-approved' | 'rejected' | 'deleted' | 'expired' | 'expires' | 'too-long';
  assetId?: Ulid;
  /** With expired and expires. */
  expiresAt?: string;
  /** With too-long: how long the media is. */
  durationSec?: number;
}

export interface Paragraph {
  id: Ulid;
  storyId: Ulid;
  channelId: string;
  kind: ParagraphKind;
  /** Plain text, never HTML. */
  text: string;
  /** Who reads it, from the people register. On a read paragraph only. */
  presenterId?: Ulid;
  /** What it plays. On a clip only, and absent until it is chosen. */
  mediaRef?: MediaRef;
  /** Read-only: its words at the channel's reading speed, or its clip's length. */
  durationSec?: number;
  /** The compare-and-set token. Moving a paragraph does not change it. */
  version: number;
  updatedBy: string;
  updatedAt: string;
}

export interface AddParagraph {
  kind: ParagraphKind;
  text?: string;
  presenterId?: Ulid;
  mediaRef?: MediaRef;
  /** The paragraph it follows; null for the first place, absent for the last. */
  afterId?: string | null;
}

export interface UpdateParagraph {
  version: number;
  kind?: ParagraphKind;
  text?: string;
  presenterId?: string | null;
  mediaRef?: MediaRef | null;
  /** Move it after this paragraph; null for the first place, absent to leave it. */
  afterId?: string | null;
}

export interface Script {
  storyId: Ulid;
  status: StoryStatus;
  /** One more with every change of any paragraph; 0 while nothing was written. Its history is under `script` and the story's id. */
  version: number;
  /** In order. */
  paragraphs: Paragraph[];
  /** Words per minute, the channel's setting `readingSpeed`. */
  readingSpeed: number;
  /** Of what is read and played. Absent while there is nothing of either. */
  durationSec?: number;
  /** Its clips that cannot air, in order; the same as the story's. */
  issues: ClipIssue[];
  present: Presence[];
}

export interface AnnouncePresence {
  /** This open script, so that one person in two windows is two and leaves one by one. */
  sessionId: string;
  paragraphId?: Ulid;
  /** Closed; forget this session now. */
  leaving?: boolean;
}

export interface Presence {
  userId: string;
  sessionId: string;
  paragraphId?: Ulid;
  at: string;
}

/** What an agency sent, as it came. It is never edited; the story made from it is. */
export interface WireItem {
  id: Ulid;
  channelId: string;
  /** The inbound feed. */
  source: Ulid;
  /** What that feed was called when it came. */
  sourceName?: string;
  /** The agency's own id, when the feed maps it. Items of one feed with the same are versions of one. */
  itemId?: string;
  receivedAt: string;
  publishedAt?: string;
  headline: string;
  /** Plain text; a blank line parts paragraphs. Absent when there is only a headline. */
  body?: string;
  /** BCP 47. */
  language?: string;
  /** IPTC: 1 is the most urgent. */
  urgency?: number;
  embargoUntil?: string;
  /** The story made from it. */
  usedInStoryId?: Ulid;
  /** The latest version of this item, when this is not it: the agency corrected or updated it. */
  newerId?: Ulid;
  version: number;
}

export interface WirePage {
  items: WireItem[];
  nextCursor?: string;
}

export interface PromoteWire {
  /** The headline when absent. */
  slug?: string;
  /** Put at the end of this rundown. */
  rundownId?: Ulid;
}

/** A story every rundown of this template starts with. */
export interface StandingStory {
  slug: string;
  title?: string;
  estDurationSec?: number;
}

/** A field that is not one of these is a 422. */
export interface RundownTemplateInput {
  /** Unique in the channel, capital letters aside. It is the title of a rundown made from it. */
  name: string;
  /** The slot's start on the channel's clock. */
  slotTime: string;
  /** The slot is after midnight, on the day after the broadcast day it belongs to. Only before noon. */
  nextDay?: boolean;
  /** IANA zone the slot is told in. */
  timezone: string;
  plannedSec: number;
  stories: StandingStory[];
}

export type RundownTemplateReplace = RundownTemplateInput & { version: number };

export type RundownTemplate = RundownTemplateInput & {
  id: Ulid;
  channelId: string;
  version: number;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
};

/** RFC 9457 Problem Details, served as application/problem+json, with the platform's keys kept: `code` is the machine key (a closed enum), `message` the text. `type` is https://atlas.example/problems/<code>, `title` constant per code, `detail` equals `message`, `instance` is urn:atlas:correlation:<correlationId>. */
export interface Error {
  type: string;
  title: string;
  status: number;
  detail: string;
  instance?: string;
  code:
    | 'VALIDATION'
    | 'UNAUTHORIZED'
    | 'FORBIDDEN'
    | 'NOT_FOUND'
    | 'CONFLICT'
    | 'PAYLOAD_TOO_LARGE'
    | 'RATE_LIMITED'
    | 'UNAVAILABLE'
    | 'INTERNAL';
  message: string;
  details?: unknown;
  correlationId?: string;
}
