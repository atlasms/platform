// The delivery log's subscriptions (EP-32.6; integration-feeds.md §13.5): the answers to the items
// feeds announced — MAM's `asset.created`, the Newsroom's `wire.received` (EP-38.5), and either's
// `feed.item.rejected` for one it would not take.
//
// Every channel's `asset.created` arrives here, and almost none are a feed's: those are skipped
// before anything is written. What IS thrown — not an envelope, off its schema, the database away —
// is retried, then dead-lettered; an answer that cannot be recorded never stops the next one.

import type { Broker, Message, Subscription } from '@atlas/messaging';
import type { DeliveryOutcome, IntegrationService } from './service.ts';

/** `*` is the channel token. */
export const DELIVERY_PATTERNS = [
  'atlas.*.asset.created',
  'atlas.*.wire.received',
  'atlas.*.feed.item.rejected',
] as const;

export interface DeliveryConsumerOptions {
  broker: Broker;
  service: IntegrationService;
  maxAttempts?: number;
  onOutcome?: (subject: string, outcome: DeliveryOutcome) => void;
  onError?: (err: unknown, msg: Message) => void;
}

export function startDeliveryConsumer(options: DeliveryConsumerOptions): Subscription[] {
  return DELIVERY_PATTERNS.map((pattern) =>
    options.broker.subscribe(
      pattern,
      async (msg) => {
        try {
          options.onOutcome?.(msg.subject, await options.service.recordDelivery(msg));
        } catch (err) {
          options.onError?.(err, msg);
          throw err;
        }
      },
      { maxAttempts: options.maxAttempts ?? 5 },
    ),
  );
}
