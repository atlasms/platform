// Delivery receipts (EP-37.7; integration-feeds.md §13.15): every pull an outbound feed's key opened,
// and every push once EP-37.6 pushes — what was delivered, to whom, when. A record, not an action:
// it is not announced and not audited, and it is kept for `feeds.receiptRetention`.

import { ValidationError } from '@atlas/service-kit';

export const RECEIPT_KINDS = ['pull', 'push'] as const;
export type ReceiptKind = (typeof RECEIPT_KINDS)[number];

export interface DeliveryReceipt {
  id: string;
  feedId: string;
  /** The feed's channel. */
  channelId: string;
  kind: ReceiptKind;
  at: string;
  /** A pull: what Atlas answered. A push: what the receiver answered — 0 when it answered nothing. */
  status: number;
  /** The body's size, when one was sent. */
  bytes?: number;
  /** A pull: the key that opened the feed. */
  keyId?: string;
  /** A pull: how it was asked. */
  method?: 'GET' | 'HEAD';
  /** An EPG pull: the broadcast days served. */
  from?: string;
  to?: string;
  /** Why it was not a delivery: a refused pull's reason, a failed push's. */
  detail?: string;
  correlationId?: string;
}

export interface ReceiptQuery {
  kind?: ReceiptKind;
  keyId?: string;
  /** The `(at, id)` of the last receipt already read. */
  before?: { at: string; id: string };
  limit: number;
}

export interface ReceiptPage {
  items: DeliveryReceipt[];
  next?: string;
}

/** The receipts' cursor: the last receipt's `(at, id)`, opaque to the client. */
export const encodeReceiptCursor = (receipt: DeliveryReceipt): string =>
  Buffer.from(JSON.stringify([receipt.at, receipt.id])).toString('base64url');

export function decodeReceiptCursor(cursor: string): NonNullable<ReceiptQuery['before']> {
  try {
    const value: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (
      Array.isArray(value) &&
      value.length === 2 &&
      typeof value[0] === 'string' &&
      typeof value[1] === 'string'
    ) {
      return { at: value[0], id: value[1] };
    }
  } catch {
    // answered below
  }
  throw new ValidationError('cursor is not one this service gave');
}

/** How often a replica prunes, at most: the schedule tick runs every 30 s, pruning need not. */
export const RECEIPT_PRUNE_EVERY_MS = 60 * 60 * 1000;

/** The default of `feeds.receiptRetention`. */
export const RECEIPT_RETENTION_DEFAULT = 'P90D';
