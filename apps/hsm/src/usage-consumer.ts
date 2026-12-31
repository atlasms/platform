// What HSM learns of an asset's use (EP-36.3): approvals and rights from MAM, airings from
// Scheduling. Read models, kept by three durables; the decision they feed is tiering.ts's.
//
// The stream keeps its history, so a deployment that upgrades to this learns what was approved and
// scheduled before it: a new durable starts at the beginning.

import type { Broker, Message, Subscription } from '@atlas/messaging';
import type { HsmService } from './service.ts';

export const USAGE_PATTERNS = [
  'atlas.*.asset.approved',
  'atlas.*.asset.updated',
  'atlas.*.schedule.updated',
] as const;

export interface UsageConsumerOptions {
  broker: Broker;
  service: HsmService;
  maxAttempts?: number;
  onError?: (err: unknown, msg: Message) => void;
}

export function startUsageConsumer(options: UsageConsumerOptions): Subscription[] {
  return USAGE_PATTERNS.map((pattern) =>
    options.broker.subscribe(
      pattern,
      async (msg) => {
        try {
          await options.service.recordUse(msg);
        } catch (err) {
          options.onError?.(err, msg);
          throw err;
        }
      },
      { maxAttempts: options.maxAttempts ?? 5 },
    ),
  );
}
