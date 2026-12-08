// The service's public surface — what a test imports, and what `main.ts` wires.
export { buildRimApp, callerOf, INTERNAL_HEADERS, type Caller, type RimAppOptions } from './app.ts';
export { fakeCategoryCheck, mamCategoryCheck, type CategoryCheck } from './category-check.ts';
export {
  DEFAULT_PART_BYTES,
  DEFAULT_UPLOAD_TTL_MS,
  DEFAULT_VALIDATE_AFTER_MS,
  DEFAULT_PLAN_HORIZON_MS,
  DEFAULT_WATCH_LEASE_MS,
  RimService,
  type Caller as ServiceCaller,
  type IngestQueuePage,
  type RimServiceOptions,
  type PlanReport,
  type WatchReport,
  SCHEDULE_UPDATED_PATTERN,
} from './service.ts';
export {
  CAPTURE_STATES,
  captureView,
  type Capture,
  type CaptureState,
  type RecorderStatus,
} from './capture.ts';
export { recordingAlert, type RecordingAlertKind } from './recording-alerts.ts';
export {
  DEFAULT_FILE_MINUTES,
  DEFAULT_PAD_SECONDS,
  isTimeZone,
  localToUtc,
  parseRecorderInput,
  planFiles,
  RECORDER_SCHEMES,
  recorderErrors,
  WEEKDAYS,
  type PlannedFile,
  type Recorder,
  type RecorderInput,
  type RecordingWindow,
  type Weekday,
} from './recorder.ts';
export {
  DEFAULT_SETTLE_SECONDS,
  isCandidate,
  normalisedPath,
  parseWatcherInput,
  watchDir,
  watcherErrors,
  type AfterPickup,
  type Pickup,
  type Watcher,
  type WatcherInput,
} from './watcher.ts';
export {
  applies,
  evaluate,
  newRuleSet,
  ON_FAIL,
  parseRuleSetInput,
  RULE_KINDS,
  type AcceptanceRule,
  type AcceptanceRuleSet,
  type AcceptanceRuleSetInput,
  type Facts,
  type OnFail,
  type Outcome,
  type RuleKind,
  type RuleScope,
  type Verdict,
} from './acceptance.ts';
export {
  aspectRatioOf,
  DEFAULT_PROBE_TIMEOUT_MS,
  ffprobeProbe,
  metadataOf,
  ProbeRefusal,
  type FfprobeOptions,
  type Probe,
} from './probe.ts';
export { fakeProbe } from './probe-fake.ts';
export { fsStaging, type Staging } from './staging.ts';
export type { JobQuery, RimStore, RimTx } from './store.ts';
export { pgMigrations, pgRimStore } from './store-pg.ts';
export { sqliteMigrations, sqliteRimStore } from './store-sqlite.ts';
export {
  checkFilename,
  expectedPartSize,
  missingParts,
  newUpload,
  parseStartUpload,
  partCountOf,
  UPLOAD_SOURCE,
  INGEST_STATES,
  type IngestJob,
  type IngestState,
  type SourceKind,
  type StartUploadInput,
  type Upload,
  type UploadPart,
  type UploadState,
  type UploadStatus,
} from './upload.ts';
export {
  captureArgs,
  ffmpegCapturer,
  type CaptureResult,
  type CaptureRun,
  type Capturer,
  type FfmpegCapturerOptions,
} from './capturer.ts';
export { fakeCapturer, type PendingCapture } from './capturer-fake.ts';
export {
  handOffFilename,
  httpHandOff,
  type HandOff,
  type HttpHandOffOptions,
} from './handoff-client.ts';
export {
  DEFAULT_CAPTURE_LEASE_MS,
  RecorderWorker,
  type RecorderWorkerOptions,
} from './recorder-worker.ts';
