// HSM's first broker consumer (EP-24.6 ◆; hsm.md §13c): MAM's `asset.deleted` — a purged asset —
// becomes a `delete` of every live file of it. Every channel's; what is thrown (not an envelope, off
// its schema, the database away) is retried, then dead-lettered.

import type { Broker, Message, Subscription } from '@atlas/messaging';
import type { HsmService } from './service.ts';

/** `*` is the channel token. */
export const ASSET_DELETED_PATTERN = 'atlas.*.asset.deleted';

export interface PurgeConsumerOptions {
  broker: Broker;
  service: HsmService;
  maxAttempts?: number;
  onOutcome?: (msg: Message, outcome: number | 'duplicate') => void;
  onError?: (err: unknown, msg: Message) => void;
}

export function startPurgeConsumer(options: PurgeConsumerOptions): Subscription {
  return options.broker.subscribe(
    ASSET_DELETED_PATTERN,
    async (msg) => {
      try {
        options.onOutcome?.(msg, await options.service.purgeAsset(msg));
      } catch (err) {
        options.onError?.(err, msg);
        throw err;
      }
    },
    { maxAttempts: options.maxAttempts ?? 5 },
  );
}
