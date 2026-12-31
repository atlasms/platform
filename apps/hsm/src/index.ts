// The service's public surface — what a test imports, and what `main.ts` wires.
export { buildHsmApp, callerOf, INTERNAL_HEADERS, type Caller, type HsmAppOptions } from './app.ts';
export {
  checkKey,
  Hashing,
  StorageArchived,
  StorageMissing,
  type ByteRange,
  type StorageDriver,
  type Written,
} from './driver.ts';
export {
  destinationViews,
  parseExportDestinations,
  type ExportDestination,
  type ExportDestinationView,
} from './export-destinations.ts';
export {
  EXPORT_STATES,
  exportView,
  parseExportRequest,
  type ExportFile,
  type ExportRequest,
  type ExportState,
  type PlayoutExport,
} from './export.ts';
export {
  exportKey,
  parsePlayoutFiles,
  playoutPath,
  type PathRewrite,
  type PlayoutFile,
  type PlayoutFilesRequest,
} from './playout.ts';
export { HSM_SETTINGS_AREA, hsmSettings, hsmSettingsAdmin } from './settings.ts';
export { loggablePath, parseRange, SANDBOX_CSP, type RangeAnswer } from './media.ts';
export { fsDriver } from './driver-fs.ts';
export { s3Driver, type S3DriverOptions } from './driver-s3.ts';
export { storageDriverConformance, type DriverHarness } from './driver-conformance.ts';
export {
  FILE_KINDS,
  fileView,
  keyFor,
  parsePlacement,
  TIERS,
  type FileEntry,
  type FileKind,
  type FileStatus,
  type PlacementInput,
  type Replica,
  type Tier,
} from './file.ts';
export {
  backoffMs,
  MAX_ATTEMPTS,
  OPERATION_KINDS,
  OperationRefusal,
  operationView,
  type Operation,
  type OperationKind,
  type OperationState,
  type WorkLane,
} from './operation.ts';
export {
  acceptedView,
  DEFAULT_READ_SPEED,
  restoreEtaSeconds,
  restoreView,
  RESTORE_STATES,
  type ReadSpeed,
  type RestoreFile,
  type RestoreRequest,
  type RestoreState,
} from './restore.ts';
export {
  HsmService,
  type Caller as ServiceCaller,
  type HsmServiceOptions,
  type OperationRequest,
} from './service.ts';
export {
  ASSET_DELETED_PATTERN,
  startPurgeConsumer,
  type PurgeConsumerOptions,
} from './purge-consumer.ts';
export { startUsageConsumer, USAGE_PATTERNS, type UsageConsumerOptions } from './usage-consumer.ts';
export {
  nearAirHours,
  parseTierPolicyInput,
  tierDecision,
  type Airing,
  type Retention,
  type TierDecision,
  type TierPolicy,
  type TierPolicyInput,
  type TierRules,
  type UseFacts,
} from './tiering.ts';
export { lastFiring, parseCron } from './cron.ts';
export { Pace, type StoredCopy, type SweepOutcome, type SweepStep } from './sweep.ts';
export type { HsmStore, HsmTx } from './store.ts';
export { sqliteHsmStore, sqliteMigrations } from './store-sqlite.ts';
export { pgHsmStore, pgMigrations } from './store-pg.ts';
export {
  driverFactory,
  parseTargetInput,
  readCredentials,
  type DriverFactory,
  type S3Credentials,
  type StorageTarget,
  type StorageTargetInput,
} from './targets.ts';
