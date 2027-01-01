import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client.ts';
import type {
  DeliveryPage,
  DeliveryStatus,
  FeedRun,
  FeedTemplate,
  InboundFeed,
  InboundFeedInput,
  MappingPreview,
  MappingPreviewRequest,
} from './generated/integration.types.ts';
import { IntegrationFeedsOperations as ops } from './generated/integration.operations.ts';

/** A page of a feed's delivery log, as asked for (EP-32.6). */
export interface DeliveryQuery {
  runId?: string;
  status?: DeliveryStatus;
  cursor?: string;
  limit?: number;
}

/**
 * Integration's inbound feeds, through the gateway (EP-32.1–32.6; integration-feeds.md §13).
 * `feed:read` lists, reads, and reads runs and the delivery log; `feed:admin` defines, replaces and
 * previews; `feed:run` (or `feed:admin`) runs one now. Disabled, never deleted — so no delete here.
 *
 * Integration refuses a definition with every problem at once, each naming its path
 * (`mapping.fields[2].transform.format: …`); a replace over a stale `version` is its 409.
 */
@Injectable({ providedIn: 'root' })
export class FeedsService {
  private readonly api = inject(ApiClient);

  list() {
    return this.api.call(ops.listInboundFeeds).as<InboundFeed[]>();
  }

  get(id: string) {
    return this.api.call(ops.getInboundFeed, { params: { id } }).as<InboundFeed>();
  }

  create(input: InboundFeedInput) {
    return this.api.call(ops.createInboundFeed, { body: input }).as<InboundFeed>();
  }

  /** The whole feed over the `version` it was read at — Integration's compare-and-set. */
  replace(id: string, input: InboundFeedInput, version: number) {
    return this.api
      .call(ops.replaceInboundFeed, { params: { id }, body: { ...input, version } })
      .as<InboundFeed>();
  }

  /** The ready-made mappings, for the news formats agencies send (EP-38.5). `feed:admin`. */
  templates() {
    return this.api.call(ops.listFeedTemplates).as<FeedTemplate[]>();
  }

  /** A mapping over a pasted sample: the first 20 items, each with its problems. Writes nothing. */
  preview(request: MappingPreviewRequest) {
    return this.api.call(ops.previewInboundMapping, { body: request }).as<MappingPreview>();
  }

  /** Queue a manual run (202): the worker fetches it through the egress guard. */
  run(id: string) {
    return this.api.call(ops.runFeed, { params: { id } }).as<FeedRun>();
  }

  runs(id: string, limit = 20) {
    return this.api
      .call(ops.listFeedRuns, { params: { id }, query: { limit: String(limit) } })
      .as<FeedRun[]>();
  }

  deliveries(id: string, query: DeliveryQuery = {}) {
    const q: Record<string, string> = {};
    if (query.runId !== undefined) q['runId'] = query.runId;
    if (query.status !== undefined) q['status'] = query.status;
    if (query.cursor !== undefined) q['cursor'] = query.cursor;
    if (query.limit !== undefined) q['limit'] = String(query.limit);
    return this.api.call(ops.getFeedDeliveries, { params: { id }, query: q }).as<DeliveryPage>();
  }
}
