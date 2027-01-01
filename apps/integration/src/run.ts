import type { TargetType } from './mapping.ts';

// A feed run (EP-32.4; integration-feeds.md §13.3): one fetch of one feed, its retries, its outcome.

export type RunTrigger = 'schedule' | 'manual';
export type RunState = 'queued' | 'running' | 'succeeded' | 'failed';

export interface FeedRun {
  id: string;
  channelId: string;
  feedId: string;
  /** The definition's version when the run was CLAIMED (queued: when it was queued). */
  feedVersion: number;
  trigger: RunTrigger;
  /** Who pressed "run now"; absent for the schedule's. */
  requestedBy?: string;
  state: RunState;
  /** 1 on the first try; a transient failure queues the next. */
  attempt: number;
  /** Not to be claimed before this — a retry's backoff. */
  notBefore: string;
  leaseHolder?: string;
  leaseUntil?: string;
  createdAt: string;
  startedAt?: string;
  finishedAt?: string;
  /** What the source answered: the final URL, status and size (after redirects). */
  fetched?: { url: string; status: number; bytes: number };
  /** How many items the items path reached, and how many had a problem (§6.2). */
  itemCount?: number;
  itemsWithProblems?: number;
  /** EP-32.5: items announced by this run, and items its feed had already seen. */
  itemsNew?: number;
  itemsDuplicate?: number;
  /** Why the LAST attempt failed — kept on a retried run until it succeeds. */
  error?: string;
  /** +1 on every write: the compare-and-set token every update of a run is guarded by. */
  revision: number;
}

/** Tries, including the first: a transient failure is retried after each delay in turn. */
export const RETRY_DELAYS_MS = [60_000, 300_000] as const;
export const MAX_ATTEMPTS = RETRY_DELAYS_MS.length + 1;
/** How long a claimed run is held before another replica may take it over. */
export const LEASE_MS = 5 * 60_000;

/** New items one run announces at most; the rest stay unrecorded and the next run takes them. */
export const NEW_ITEMS_PER_RUN = 500;

/** An item a feed has seen (EP-32.5) as it is first recorded: its key, and what it was announced as. */
export interface NewFeedItem {
  feedId: string;
  itemKey: string;
  channelId: string;
  targetType: TargetType;
  /** The id Integration minted for it: the asset's, or the wire item's. */
  targetId: string;
  runId: string;
  firstSeenAt: string;
}

/**
 * What became of an announced item (EP-32.6, the delivery log): `announced` until MAM, or the
 * Newsroom for a wire, answers; then `created` (its `asset.created`, its `wire.received`) or
 * `rejected` (a `feed.item.rejected`, with every problem).
 */
export const DELIVERY_STATUSES = ['announced', 'created', 'rejected'] as const;
export type DeliveryStatus = (typeof DELIVERY_STATUSES)[number];

/** An item a feed has seen, and its delivery. */
export interface FeedItem extends NewFeedItem {
  status: DeliveryStatus;
  /** When the answer was recorded. */
  settledAt?: string;
  /** Why it was refused — `rejected` only. */
  problems?: string[];
}

/** An item as the delivery log shows it: its id under the name of what it is. */
export type FeedDelivery = Omit<FeedItem, 'targetType' | 'targetId'> &
  ({ assetId: string } | { wireId: string });

export const deliveryOf = ({ targetType, targetId, ...item }: FeedItem): FeedDelivery => ({
  ...item,
  ...(targetType === 'wire' ? { wireId: targetId } : { assetId: targetId }),
});

/** A page of the delivery log: newest first, after an opaque cursor. */
export interface DeliveryQuery {
  runId?: string;
  status?: DeliveryStatus;
  /** The `(firstSeenAt, itemKey)` of the last item already read. */
  before?: { firstSeenAt: string; itemKey: string };
  limit: number;
}

export type DeliveryCounts = Record<DeliveryStatus, number>;

export const SCHEDULE_MIN_MINUTES = 5;
export const SCHEDULE_MAX_MINUTES = 7 * 24 * 60;
