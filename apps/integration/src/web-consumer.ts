// The web connector's consumer (EP-37.10 part 3; integration-feeds.md §13.19): `asset.approved` and
// `schedule.sent-to-air` from every channel, into publications — durable, every replica on the same
// consumers, idempotent (the seen-mark commits with what it queued), retried then dead-lettered.

import type { Broker, Message, Subscription } from '@atlas/messaging';
import type { IntegrationService } from './service.ts';
import { WEB_PATTERNS } from './web.ts';

export interface WebConsumerOptions {
  broker: Broker;
  service: IntegrationService;
  maxAttempts?: number;
  onQueued?: (subject: string, queued: number) => void;
  onError?: (err: unknown, msg: Message) => void;
}

export function startWebConsumer(options: WebConsumerOptions): Subscription[] {
  return WEB_PATTERNS.map((pattern) =>
    options.broker.subscribe(
      pattern,
      async (msg) => {
        try {
          options.onQueued?.(msg.subject, await options.service.applyWebEvent(msg));
        } catch (err) {
          options.onError?.(err, msg);
          throw err;
        }
      },
      { maxAttempts: options.maxAttempts ?? 5 },
    ),
  );
}
