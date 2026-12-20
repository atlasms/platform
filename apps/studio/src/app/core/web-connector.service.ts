import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client.ts';
import type {
  IssuedWebTargetSecret,
  WebPublication,
  WebTarget,
  WebTargetInput,
} from './generated/integration.types.ts';
import { IntegrationFeedsOperations as ops } from './generated/integration.operations.ts';

/**
 * Integration's web publish connector, through the gateway (EP-37.10; integration-feeds.md §13.19):
 * the SITES a category's web profile names by key, each with a signing secret shown once, and the
 * PUBLICATIONS the connector made of approvals, airings and requests. `feed:read` reads both;
 * `feed:admin` writes a site, issues its secret, publishes and withdraws.
 */
@Injectable({ providedIn: 'root' })
export class WebConnectorService {
  private readonly api = inject(ApiClient);

  sites() {
    return this.api.call(ops.listWebTargets).as<WebTarget[]>();
  }

  site(id: string) {
    return this.api.call(ops.getWebTarget, { params: { id } }).as<WebTarget>();
  }

  createSite(input: WebTargetInput) {
    return this.api.call(ops.createWebTarget, { body: input }).as<WebTarget>();
  }

  /** The whole site over the `version` it was read at; the key cannot change (a 422). */
  replaceSite(id: string, input: WebTargetInput, version: number) {
    return this.api
      .call(ops.replaceWebTarget, { params: { id }, body: { ...input, version } })
      .as<WebTarget>();
  }

  /** The site's signing secret — in this answer only; replaces the last at once. */
  issueSecret(id: string) {
    return this.api.call(ops.issueWebTargetSecret, { params: { id } }).as<IssuedWebTargetSecret>();
  }

  publications(query: { state?: WebPublication['state']; limit?: number } = {}) {
    return this.api
      .call(ops.listWebPublications, {
        query: {
          ...(query.state !== undefined ? { state: query.state } : {}),
          ...(query.limit !== undefined ? { limit: query.limit } : {}),
        },
      })
      .as<WebPublication[]>();
  }

  /** Publish an approved asset to its category's site — now, or when its window opens. */
  publish(assetId: string) {
    return this.api.call(ops.publishToWeb, { body: { assetId } }).as<WebPublication>();
  }

  withdraw(id: string) {
    return this.api.call(ops.withdrawFromWeb, { params: { id } }).as<WebPublication>();
  }
}
