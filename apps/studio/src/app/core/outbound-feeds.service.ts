import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client.ts';
import type {
  FeedKey,
  IssuedFeedKey,
  IssuedPushSecret,
  OutboundFeed,
  OutboundFeedInput,
  PushState,
  ReceiptPage,
} from './generated/integration.types.ts';
import { IntegrationFeedsOperations as ops } from './generated/integration.operations.ts';

/**
 * Integration's OUTBOUND feeds and their API keys, through the gateway (EP-37.4; integration-feeds.md
 * §13.8). `feed:read` lists and reads a feed; `feed:admin` defines and replaces it, and is the only
 * grant that sees or touches its keys. A key's secret is in `issueKey`'s answer ONCE — Integration
 * stores only its hash — so nothing here can fetch it again. Disabled, never deleted.
 */
@Injectable({ providedIn: 'root' })
export class OutboundFeedsService {
  private readonly api = inject(ApiClient);

  list() {
    return this.api.call(ops.listOutboundFeeds).as<OutboundFeed[]>();
  }

  get(id: string) {
    return this.api.call(ops.getOutboundFeed, { params: { id } }).as<OutboundFeed>();
  }

  create(input: OutboundFeedInput) {
    return this.api.call(ops.createOutboundFeed, { body: input }).as<OutboundFeed>();
  }

  /** The whole feed over the `version` it was read at; the slug cannot change (a 422). */
  replace(id: string, input: OutboundFeedInput, version: number) {
    return this.api
      .call(ops.replaceOutboundFeed, { params: { id }, body: { ...input, version } })
      .as<OutboundFeed>();
  }

  keys(id: string) {
    return this.api.call(ops.listFeedKeys, { params: { id } }).as<FeedKey[]>();
  }

  /** A new key — the answer carries its secret, this once. */
  issueKey(id: string, label?: string) {
    return this.api
      .call(ops.issueFeedKey, { params: { id }, body: label !== undefined ? { label } : {} })
      .as<IssuedFeedKey>();
  }

  revokeKey(id: string, keyId: string) {
    return this.api.call(ops.revokeFeedKey, { params: { id, keyId } }).as<FeedKey>();
  }

  /** EP-37.7: every pull and push, newest first (`feed:admin` — a receipt names the key). */
  receipts(id: string, query: { kind?: 'pull' | 'push'; cursor?: string; limit?: number } = {}) {
    return this.api
      .call(ops.listFeedReceipts, {
        params: { id },
        query: {
          ...(query.kind !== undefined ? { kind: query.kind } : {}),
          ...(query.cursor !== undefined ? { cursor: query.cursor } : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        },
      })
      .as<ReceiptPage>();
  }

  /** EP-37.6: the push state — never its secret (`feed:read`). */
  pushState(id: string) {
    return this.api.call(ops.getPushState, { params: { id } }).as<PushState>();
  }

  /** Push at the next tick, even unchanged (`feed:admin`). */
  pushNow(id: string) {
    return this.api.call(ops.pushNow, { params: { id } }).as<PushState>();
  }

  /** The push signing secret — in this answer only; replaces the last at once. */
  issuePushSecret(id: string) {
    return this.api.call(ops.issuePushSecret, { params: { id } }).as<IssuedPushSecret>();
  }
}
