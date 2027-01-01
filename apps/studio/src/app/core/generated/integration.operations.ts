// GENERATED FROM docs/architecture/openapi/integration-feeds.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: Integration's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

/**
 * Every operation in integration-feeds.yaml: method, the path as the gateway serves it, and its path
 * parameters. Studio's `ApiClient` builds each request from one of these entries.
 */
export const IntegrationFeedsOperations = {
  /** The channel's inbound feeds, enabled or not, by name (feed:read) */
  listInboundFeeds: { method: 'GET', path: '/api/v1/feeds/in', params: [] },
  /** Define an inbound JSON/XML feed in the caller's channel (feed:admin) */
  createInboundFeed: { method: 'POST', path: '/api/v1/feeds/in', params: [] },
  /** Preview a mapping on a pasted sample — the first 20 items, each with its problems (feed:admin) */
  previewInboundMapping: { method: 'POST', path: '/api/v1/feeds/in/preview', params: [] },
  /** The ready-made mappings — the news formats agencies send, mapped to a wire (feed:admin) */
  listFeedTemplates: { method: 'GET', path: '/api/v1/feeds/in/templates', params: [] },
  /** One inbound feed; another channel's is a 404 (feed:read) */
  getInboundFeed: { method: 'GET', path: '/api/v1/feeds/in/{id}', params: ['id'] },
  /** Replace a feed; `version` must be the current one, or 409 (feed:admin) */
  replaceInboundFeed: { method: 'PUT', path: '/api/v1/feeds/in/{id}', params: ['id'] },
  /** The channel's outbound feeds, enabled or not, by name (feed:read) */
  listOutboundFeeds: { method: 'GET', path: '/api/v1/feeds/out', params: [] },
  /** Define an outbound feed; a slug taken anywhere in the deployment is a 409 (feed:admin) */
  createOutboundFeed: { method: 'POST', path: '/api/v1/feeds/out', params: [] },
  /** One outbound feed; another channel's is a 404 (feed:read) */
  getOutboundFeed: { method: 'GET', path: '/api/v1/feeds/out/{id}', params: ['id'] },
  /** Replace a feed over `version` (409 when stale); its slug cannot change — 422 (feed:admin) */
  replaceOutboundFeed: { method: 'PUT', path: '/api/v1/feeds/out/{id}', params: ['id'] },
  /** A feed's keys, revoked ones too, newest first — no secrets (feed:admin) */
  listFeedKeys: { method: 'GET', path: '/api/v1/feeds/out/{id}/keys', params: ['id'] },
  /** Issue a key — the secret is shown in this answer and never again; 409 at five live keys (feed:admin) */
  issueFeedKey: { method: 'POST', path: '/api/v1/feeds/out/{id}/keys', params: ['id'] },
  /** Revoke a key at once; it is kept, never deleted; revoking twice is a 409 (feed:admin) */
  revokeFeedKey: {
    method: 'POST',
    path: '/api/v1/feeds/out/{id}/keys/{keyId}/revoke',
    params: ['id', 'keyId'],
  },
  /** The feed's push state — never its secret (feed:read) */
  getPushState: { method: 'GET', path: '/api/v1/feeds/out/{id}/push', params: ['id'] },
  /** Push at the next tick, even if the document has not changed; audited (feed:admin) */
  pushNow: { method: 'POST', path: '/api/v1/feeds/out/{id}/push', params: ['id'] },
  /** Issue the feed's push signing secret — shown in this answer only; replaces the last at once (feed:admin) */
  issuePushSecret: { method: 'POST', path: '/api/v1/feeds/out/{id}/push/secret', params: ['id'] },
  /** A feed's delivery receipts, newest first (feed:admin — a receipt names the key) */
  listFeedReceipts: { method: 'GET', path: '/api/v1/feeds/out/{id}/deliveries', params: ['id'] },
  /** Run an inbound feed now (feed:run, or feed:admin) */
  runFeed: { method: 'POST', path: '/api/v1/feeds/{id}/run', params: ['id'] },
  /** A feed's runs, newest first (feed:read) */
  listFeedRuns: { method: 'GET', path: '/api/v1/feeds/{id}/runs', params: ['id'] },
  /** Every Integration setting, resolved for the caller, with the rows behind it (config:read or config:admin) */
  getIntegrationSettings: { method: 'GET', path: '/api/v1/settings/integration', params: [] },
  /** Set one level — compare-and-set on version, validated from the descriptor, audited and announced (config.changed) in one transaction. feeds.egressAllowlist is deployment-only. */
  putIntegrationSetting: {
    method: 'PUT',
    path: '/api/v1/settings/integration/{key}',
    params: ['key'],
  },
  /** Reset one level to inherited — the same permission and compare-and-set as a write */
  resetIntegrationSetting: {
    method: 'DELETE',
    path: '/api/v1/settings/integration/{key}',
    params: ['key'],
  },
  /** A feed's delivery log, newest first (feed:read) */
  getFeedDeliveries: { method: 'GET', path: '/api/v1/feeds/{id}/deliveries', params: ['id'] },
  /** Pull an outbound feed with its key — XMLTV, TV-Anytime, the HbbTV launcher or a custom shape */
  pullFeed: { method: 'GET', path: '/pub/{slug}', params: ['slug'] },
  /** The channel's sites, by name (feed:read) */
  listWebTargets: { method: 'GET', path: '/api/v1/connectors/web-targets', params: [] },
  /** A new site; a key the channel uses is a 409 (feed:admin) */
  createWebTarget: { method: 'POST', path: '/api/v1/connectors/web-targets', params: [] },
  /** A site (feed:read) */
  getWebTarget: { method: 'GET', path: '/api/v1/connectors/web-targets/{id}', params: ['id'] },
  /** Replace over the version read; the key is fixed (feed:admin) */
  replaceWebTarget: { method: 'PUT', path: '/api/v1/connectors/web-targets/{id}', params: ['id'] },
  /** Issue the site's signing secret — shown in this answer only; replaces the last at once (feed:admin) */
  issueWebTargetSecret: {
    method: 'POST',
    path: '/api/v1/connectors/web-targets/{id}/secret',
    params: ['id'],
  },
  /** The channel's publications, newest first (feed:read) */
  listWebPublications: { method: 'GET', path: '/api/v1/connectors/web-publications', params: [] },
  /** Publish an approved asset to its category's site by hand - now, or when its window opens; audited (feed:admin) */
  publishToWeb: { method: 'POST', path: '/api/v1/connectors/web-publications', params: [] },
  /** Withdraw a published record now; audited (feed:admin). Anything not published is a 409. */
  withdrawFromWeb: {
    method: 'POST',
    path: '/api/v1/connectors/web-publications/{id}/withdraw',
    params: ['id'],
  },
  /** List connectors (EPG/HbbTV/social/web) (feed:read) */
  listConnectors: { method: 'GET', path: '/api/v1/connectors', params: [] },
  /** Configure a connector (feed:admin) */
  createConnector: { method: 'POST', path: '/api/v1/connectors', params: [] },
} as const;

export type IntegrationFeedsOperation = keyof typeof IntegrationFeedsOperations;
