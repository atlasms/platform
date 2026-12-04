// The integration store: a port with two adapters — node:sqlite for the tests, Postgres in
// production — held to ONE conformance suite (store-conformance.ts), the shape of every store here.
//
// A feed is a document (it grows a mapping, a schedule and a target story by story) with the
// columns the reads and the compare-and-set need beside it: `channel_id`, `version`, `name`.

import type { OutboxRecord } from '@atlas/messaging';
import type { InboundFeed } from './feed.ts';

export interface IntegrationStore {
  transaction<T>(fn: (tx: IntegrationTx) => Promise<T>): Promise<T>;
  /** One feed by id, whatever its channel — the service decides what the caller may see. */
  inboundFeed(id: string): Promise<InboundFeed | undefined>;
  /** A channel's inbound feeds, enabled or not, by name then id. */
  inboundFeeds(channelId: string): Promise<InboundFeed[]>;
  close(): Promise<void>;
}

export interface IntegrationTx {
  /**
   * Write a feed. Without `ifVersion` it INSERTS only (`false`: the id exists). With it, it replaces
   * only that version — compare-and-set: `false` means someone wrote in between and nothing was
   * written. Never a blind upsert: that is how two administrators each lose the other's change.
   */
  putInboundFeed(feed: InboundFeed, ifVersion?: number): Promise<boolean>;
  enqueue(record: OutboxRecord): Promise<void>;
}
