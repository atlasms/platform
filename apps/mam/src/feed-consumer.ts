// The feed-item subscription (EP-32.5; integration-feeds.md §13.4): `feed.item.received` becomes an
// asset, or `feed.item.rejected`.
//
// An item MAM cannot create is acknowledged with a rejection (createFromFeed commits it with the
// seen-mark), because a retry would never pass. What IS thrown — not an envelope, off its schema,
// an id already used in another channel, the database away — is retried, then dead-lettered.

import type { Broker, Message, Subscription } from '@atlas/messaging';
import type { FeedItemOutcome, MamService } from './service.ts';

/** Every channel's `feed.item.received` — `*` is the channel token. */
export const FEED_ITEM_PATTERN = 'atlas.*.feed.item.received';

export interface FeedItemConsumerOptions {
  broker: Broker;
  service: MamService;
  maxAttempts?: number;
  onOutcome?: (subject: string, outcome: FeedItemOutcome) => void;
  onError?: (err: unknown, msg: Message) => void;
}

export function startFeedItemConsumer(options: FeedItemConsumerOptions): Subscription {
  return options.broker.subscribe(
    FEED_ITEM_PATTERN,
    async (msg) => {
      try {
        options.onOutcome?.(msg.subject, await options.service.createFromFeed(msg));
      } catch (err) {
        options.onError?.(err, msg);
        throw err;
      }
    },
    { maxAttempts: options.maxAttempts ?? 5 },
  );
}
