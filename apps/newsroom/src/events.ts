// Taking other services' events off the bus.

import { envelopeShapeErrors, validatePayload, type Envelope } from '@atlas/contracts';
import type { Broker, Message, Subscription } from '@atlas/messaging';
import { ValidationError } from '@atlas/service-kit';

/**
 * The event in a message, or `undefined` when it is of none of these types. What is not an envelope,
 * or not what its type says, is thrown: dead-lettered in the end, never skipped.
 */
export function eventIn<P extends object>(
  msg: Message,
  types: readonly string[],
): Envelope<P> | undefined {
  const refuse = (errors: readonly { path: string; message: string }[]) => {
    const why = errors.map((e) => `${e.path} ${e.message}`).join('; ');
    return new ValidationError(`message ${msg.id} on ${msg.subject}: ${why}`);
  };
  const shape = envelopeShapeErrors(msg.body);
  if (!shape.valid) throw refuse(shape.errors);
  const envelope = msg.body as Envelope<P>;
  if (!types.includes(envelope.type)) return undefined;
  const check = validatePayload(envelope.type, envelope.payload);
  if (!check.valid) throw refuse(check.errors);
  return envelope;
}

export interface ConsumerOptions<Outcome> {
  broker: Broker;
  pattern: string;
  handle: (msg: Message) => Promise<Outcome>;
  maxAttempts?: number;
  onHandled?: (subject: string, outcome: Outcome) => void;
  onError?: (err: unknown, msg: Message) => void;
}

export function startConsumer<Outcome>(options: ConsumerOptions<Outcome>): Subscription {
  return options.broker.subscribe(
    options.pattern,
    async (msg) => {
      try {
        // On a line of its own: as an argument of the optional call, it would not run without one.
        const outcome = await options.handle(msg);
        options.onHandled?.(msg.subject, outcome);
      } catch (err) {
        options.onError?.(err, msg);
        throw err;
      }
    },
    { maxAttempts: options.maxAttempts ?? 5 },
  );
}
