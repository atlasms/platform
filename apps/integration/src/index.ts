// The service's public surface — what a test imports, and what `main.ts` wires.
export {
  buildIntegrationApp,
  callerOf,
  INTERNAL_HEADERS,
  type Caller,
  type IntegrationAppOptions,
} from './app.ts';
export {
  FEED_FORMATS,
  parseInboundFeedInput,
  parseInboundFeedReplace,
  sourceUrlProblem,
  type FeedFormat,
  type InboundFeed,
  type InboundFeedInput,
} from './feed.ts';
export {
  IntegrationService,
  type IntegrationServiceOptions,
  type ServiceCaller,
} from './service.ts';
export type { IntegrationStore, IntegrationTx } from './store.ts';
export { sqliteIntegrationStore, sqliteMigrations } from './store-sqlite.ts';
export { pgIntegrationStore, pgMigrations } from './store-pg.ts';
