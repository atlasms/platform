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
  /** EP-32.5: items announced to MAM by this run, and items its feed had already seen. */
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

/** An item a feed has seen (EP-32.5): its key, and the asset id it was announced with. */
export interface FeedItem {
  feedId: string;
  itemKey: string;
  channelId: string;
  assetId: string;
  runId: string;
  firstSeenAt: string;
}

export const SCHEDULE_MIN_MINUTES = 5;
export const SCHEDULE_MAX_MINUTES = 7 * 24 * 60;
