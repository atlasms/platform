import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client.ts';
import type {
  FeedKey,
  IssuedFeedKey,
  OutboundFeed,
  OutboundFeedInput,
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
}
