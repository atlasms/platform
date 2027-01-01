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
  parsePreviewRequest,
  PREVIEW_ITEMS,
  SAMPLE_MAX,
  sourceUrlProblem,
  type FeedFormat,
  type InboundFeed,
  type InboundFeedInput,
} from './feed.ts';
export {
  DATE_FORMATS,
  parseDate,
  parseDocument,
  parseMapping,
  runMapping,
  TARGET_SETS,
  TARGET_TYPES,
  TRANSFORM_KINDS,
  type FeedMapping,
  type FieldValue,
  type MappedItem,
  type MappingRow,
  type MappingRun,
  type PendingLookup,
  type TargetType,
  type Transform,
} from './mapping.ts';
export { FEED_TEMPLATES, type FeedTemplate } from './templates.ts';
export { textOfHtml } from './html.ts';
export { parseXml, type XmlElement } from './xml.ts';
export { startWebConsumer, type WebConsumerOptions } from './web-consumer.ts';
export {
  airingOf,
  notPublishing,
  PUBLICATION_STATES,
  WEB_PATTERNS,
  webRecord,
  withdrawAtOf,
  type PublicationSource,
  type PublicationState,
  type WebPublication,
  type WebRecord,
} from './web.ts';
export {
  parseWebTargetInput,
  parseWebTargetReplace,
  webTargetView,
  type WebTarget,
  type WebTargetInput,
  type WebTargetView,
} from './web-target.ts';
export {
  destinationOf,
  documentHash,
  parsePush,
  PUSH_CHECK_MS,
  PUSH_MAX_ATTEMPTS,
  retryDelayMs,
  signPush,
  type PushState,
  type PushStateView,
} from './push.ts';
export {
  ASSET_FIELDS,
  AssetSourceError,
  CUSTOM_ASSETS_MAX,
  CUSTOM_FIELDS_MAX,
  mamAssetSource,
  parseCustom,
  renderCustom,
  SCHEDULE_FIELDS,
  type AssetSource,
  type CustomFeed,
  type CustomSource,
  type MamAssetSourceOptions,
} from './custom.ts';
export {
  decodeReceiptCursor,
  encodeReceiptCursor,
  RECEIPT_KINDS,
  RECEIPT_PRUNE_EVERY_MS,
  RECEIPT_RETENTION_DEFAULT,
  type DeliveryReceipt,
  type ReceiptKind,
  type ReceiptPage,
  type ReceiptQuery,
} from './receipt.ts';
export {
  decodeCursor,
  encodeCursor,
  IntegrationService,
  PULL_MAX_DAYS,
  pullRange,
  type DeliveryOutcome,
  type DeliveryPage,
  type IntegrationServiceOptions,
  type ServiceCaller,
  type WorkOutcome,
} from './service.ts';
export {
  allowlistOf,
  FetchFailure,
  guardedFetch,
  guardedPost,
  hostAllowed,
  isForbiddenAddress,
  MAX_REDIRECTS,
  type EgressOptions,
  type Fetched,
  type ResolvedAddress,
} from './egress.ts';
export {
  DELIVERY_PATTERNS,
  startDeliveryConsumer,
  type DeliveryConsumerOptions,
} from './delivery-consumer.ts';
export {
  DELIVERY_STATUSES,
  LEASE_MS,
  MAX_ATTEMPTS,
  RETRY_DELAYS_MS,
  type DeliveryCounts,
  type DeliveryQuery,
  type DeliveryStatus,
  type FeedDelivery,
  type FeedItem,
  type FeedRun,
  type NewFeedItem,
  type RunState,
  type RunTrigger,
} from './run.ts';
export { integrationSettings, integrationSettingsAdmin } from './settings.ts';
export {
  hashSecret,
  MAX_LIVE_KEYS,
  OUTBOUND_KINDS,
  parseKeyRequest,
  parseOutboundFeedInput,
  parseOutboundFeedReplace,
  type FeedKey,
  type FeedKeyView,
  type IssuedFeedKey,
  type OutboundFeed,
  type OutboundFeedInput,
  type OutboundKind,
} from './outbound.ts';
export {
  applyEpgEvent,
  EPG_PATTERNS,
  resolveEpg,
  resolveWeb,
  startEpgConsumer,
  type EpgCategory,
  type EpgFields,
  type WebFields,
  type EpgOutcome,
  type EpgSchedule,
  type Programme,
} from './epg.ts';
export {
  buildEpg,
  toXmltv,
  xmlText,
  xmltvTime,
  type EpgProgramme,
  type XmltvChannel,
} from './epg-build.ts';
export { cridOf, toTvAnytime, TVA_NAMESPACE, tvaDuration, type TvaService } from './tv-anytime.ts';
export { toHbbtvLauncher, type LauncherDocument, type LauncherProgramme } from './hbbtv.ts';
export { LAUNCHER_APPS_MAX, type LauncherApp } from './outbound.ts';
export type { IntegrationStore, IntegrationTx } from './store.ts';
export { sqliteIntegrationStore, sqliteMigrations } from './store-sqlite.ts';
export { pgIntegrationStore, pgMigrations } from './store-pg.ts';
