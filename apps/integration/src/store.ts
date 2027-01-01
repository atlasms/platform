// The integration store: a port with two adapters — node:sqlite for the tests, Postgres in
// production — held to ONE conformance suite (store-conformance.ts), the shape of every store here.
//
// A feed is a document (it grows a mapping, a schedule and a target story by story) with the
// columns the reads and the compare-and-set need beside it: `channel_id`, `version`, `name`.

import type { OutboxRecord } from '@atlas/messaging';
import type { StoredSetting } from '@atlas/data';
import type { EpgCategory, EpgSchedule } from './epg.ts';
import type { InboundFeed } from './feed.ts';
import type { FeedKey, OutboundFeed } from './outbound.ts';
import type { DeliveryReceipt, ReceiptQuery } from './receipt.ts';
import type { PushState } from './push.ts';
import type { WebTarget } from './web-target.ts';
import type { PublicationState, WebPublication } from './web.ts';
import type { TargetType } from './mapping.ts';
import type { DeliveryCounts, DeliveryQuery, FeedItem, FeedRun, NewFeedItem } from './run.ts';

export interface IntegrationStore {
  transaction<T>(fn: (tx: IntegrationTx) => Promise<T>): Promise<T>;
  /** One feed by id, whatever its channel — the service decides what the caller may see. */
  inboundFeed(id: string): Promise<InboundFeed | undefined>;
  /** A channel's inbound feeds, enabled or not, by name then id. */
  inboundFeeds(channelId: string): Promise<InboundFeed[]>;
  /** Every ENABLED feed, across channels — what the scheduler walks. */
  enabledInboundFeeds(): Promise<InboundFeed[]>;

  // --- outbound feeds and their keys (EP-37.4) ---
  outboundFeed(id: string): Promise<OutboundFeed | undefined>;
  /** A channel's outbound feeds, enabled or not, by name then id (byte order, as inbound). */
  outboundFeeds(channelId: string): Promise<OutboundFeed[]>;
  /** The feed a public URL names, whatever its channel — slugs are unique across the deployment. */
  outboundFeedBySlug(slug: string): Promise<OutboundFeed | undefined>;
  feedKey(id: string): Promise<FeedKey | undefined>;
  /** A feed's keys, revoked ones too, newest first. */
  feedKeys(feedId: string): Promise<FeedKey[]>;
  /**
   * A feed's delivery receipts (EP-37.7), newest first — by `at`, then `id`, both descending, in
   * byte order — optionally of one kind or one key, after a keyset cursor.
   */
  receipts(feedId: string, query: ReceiptQuery): Promise<DeliveryReceipt[]>;
  /** A site of the web connector (EP-37.10), whatever its channel. */
  webTarget(id: string): Promise<WebTarget | undefined>;
  /** A channel's sites, by name then id. */
  webTargets(channelId: string): Promise<WebTarget[]>;
  /** The site a category's `webTarget` names in its channel. */
  webTargetByKey(channelId: string, key: string): Promise<WebTarget | undefined>;
  /** A web publication (EP-37.10 part 3), whatever its channel. */
  webPublication(id: string): Promise<WebPublication | undefined>;
  /** The publication filling one slot: a site, an asset, an airing (`''` for none). */
  webPublicationFor(
    channelId: string,
    targetKey: string,
    assetId: string,
    itemKey: string,
  ): Promise<WebPublication | undefined>;
  /** A channel's publications, newest first, optionally in one state. */
  webPublications(
    channelId: string,
    query: { state?: PublicationState; limit: number },
  ): Promise<WebPublication[]>;
  /** Publications due at `now` and not leased (or leased past it), soonest first. */
  dueWebPublications(now: string, limit: number): Promise<WebPublication[]>;
  /** A feed's push state (EP-37.6), if it has one. */
  pushState(feedId: string): Promise<PushState | undefined>;
  /** Push states due at `now` and not leased (or leased past it), soonest first. */
  duePushes(now: string, limit: number): Promise<PushState[]>;

  // --- the EPG's read models (EP-37.8) ---
  epgSchedule(scheduleId: string): Promise<EpgSchedule | undefined>;
  /** A channel's schedules whose broadcast day is in [from, to] (YYYY-MM-DD), by day. */
  epgSchedules(channelId: string, from: string, to: string): Promise<EpgSchedule[]>;
  /** A channel's categories as held, by path. */
  epgCategories(channelId: string): Promise<EpgCategory[]>;

  // --- runs (EP-32.4) ---
  run(id: string): Promise<FeedRun | undefined>;
  /** A feed's runs, newest first. */
  runs(feedId: string, limit: number): Promise<FeedRun[]>;
  /** A feed's newest run, whatever its state — where its schedule counts from. */
  lastRun(feedId: string): Promise<FeedRun | undefined>;
  /** The feed's queued or running run, if it has one (it has at most one). */
  activeRun(feedId: string): Promise<FeedRun | undefined>;
  /**
   * Runs a worker may claim at `now`: queued with `notBefore` passed, or running with a lapsed
   * lease (a replica died mid-fetch). Oldest `notBefore` first.
   */
  dueRuns(now: string, limit: number): Promise<FeedRun[]>;
  /** An item a feed has seen, by its key (EP-32.5). */
  feedItem(feedId: string, itemKey: string): Promise<FeedItem | undefined>;
  /** The item announced under this id, if any (EP-32.6) — what the answer to it is matched by. */
  feedItemByTarget(type: TargetType, id: string): Promise<FeedItem | undefined>;
  /**
   * A feed's delivery log (EP-32.6): its items newest first (by when first seen, then key, both
   * descending, in byte order), optionally of one run or one status, after a keyset cursor.
   */
  deliveries(feedId: string, query: DeliveryQuery): Promise<FeedItem[]>;
  /** How many of a feed's items (of one run, if given) are in each delivery status. */
  deliveryCounts(feedId: string, runId?: string): Promise<DeliveryCounts>;

  // --- settings (EP-33.2): Integration's area ---
  settings(filter: { channelId: string; userId?: string }): Promise<StoredSetting[]>;
  setting(key: string, level: string, scopeId: string): Promise<StoredSetting | undefined>;
  /** The area's snapshot version: the sum of its rows' versions (§13.3), monotonic. */
  configVersion(): Promise<number>;
  close(): Promise<void>;
}

export interface IntegrationTx {
  /**
   * Write a feed. Without `ifVersion` it INSERTS only (`false`: the id exists). With it, it replaces
   * only that version — compare-and-set: `false` means someone wrote in between and nothing was
   * written. Never a blind upsert: that is how two administrators each lose the other's change.
   */
  putInboundFeed(feed: InboundFeed, ifVersion?: number): Promise<boolean>;
  /**
   * Write an outbound feed — as `putInboundFeed`. An insert is also `false` when its SLUG is taken
   * (unique across the deployment); the caller tells the two apart outside the transaction.
   */
  putOutboundFeed(feed: OutboundFeed, ifVersion?: number): Promise<boolean>;
  /** Insert a key (EP-37.4). Ids are fresh ULIDs and hashes of fresh secrets: it never collides. */
  insertFeedKey(key: FeedKey): Promise<void>;
  /** Revoke a live key: `false` when it is already revoked (or is not there). */
  revokeFeedKey(id: string, at: string, by: string): Promise<boolean>;
  /** Record a delivery receipt (EP-37.7). Ids are fresh ULIDs: it never collides. */
  insertReceipt(receipt: DeliveryReceipt): Promise<void>;
  /** Delete every receipt from before `before` (an instant); how many went. */
  pruneReceipts(before: string): Promise<number>;
  /**
   * Write a push state. Without `ifRevision` it INSERTS only (`false`: the feed has one); with it,
   * it replaces only that revision — compare-and-set, which is also how a replica CLAIMS a push.
   */
  putPushState(state: PushState, ifRevision?: number): Promise<boolean>;
  /**
   * Write a site — as `putOutboundFeed`: insert only without `ifVersion` (`false` when the id or
   * the channel's key is taken), compare-and-set with it.
   */
  putWebTarget(target: WebTarget, ifVersion?: number): Promise<boolean>;
  /**
   * Write a publication: insert only without `ifRevision` (`false` when its slot is taken — a site,
   * an asset, an airing), compare-and-set with it, which is also how a replica claims one.
   */
  putWebPublication(publication: WebPublication, ifRevision?: number): Promise<boolean>;
  enqueue(record: OutboxRecord): Promise<void>;
  /** Write a schedule's programmes over what is held (EP-37.8; the caller judged the version). */
  putEpgSchedule(schedule: EpgSchedule): Promise<void>;
  putEpgCategory(category: EpgCategory): Promise<void>;
  deleteEpgCategory(channelId: string, categoryId: string): Promise<void>;
  /**
   * Insert a run. `false` when the feed already has an active run (one queued or running per feed,
   * held by a partial unique index) — the scheduler and "run now" cannot start two.
   */
  insertRun(run: FeedRun): Promise<boolean>;
  /** Write a run over the revision it was read at; `false`: it moved, nothing was written. */
  putRun(run: FeedRun, ifRevision: number): Promise<boolean>;
  /** Record an item the feed has seen, `announced`; `false` when its key was already recorded — a duplicate. */
  recordItem(item: NewFeedItem): Promise<boolean>;
  /**
   * Record MAM's answer for an item (EP-32.6) — only over `announced`, and only in the channel it
   * was announced in: `false` when there is no such item or it is already settled.
   */
  settleItem(
    where: { channelId: string; feedId: string; itemKey: string },
    outcome: { status: 'created' | 'rejected'; at: string; problems?: readonly string[] },
  ): Promise<boolean>;
  /** The consumer's durable dedup mark, in this transaction; `false`: the message was seen. */
  markSeen(messageId: string): Promise<boolean>;
  /** Write a setting row (compare-and-set as @atlas/data's table does) and return the area's new version. */
  putSetting(row: Omit<StoredSetting, 'area'>, ifVersion?: number): Promise<number>;
}
