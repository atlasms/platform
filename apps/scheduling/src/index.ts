// The service's public surface — what a test imports, and what `main.ts` wires.
export {
  buildSchedulingApp,
  callerOf,
  INTERNAL_HEADERS,
  type Caller,
  type SchedulingAppOptions,
} from './app.ts';
export {
  checkItem,
  checkReel,
  endOf,
  inReelOrder,
  ITEM_TYPES,
  parseCreateSchedule,
  parseItemInput,
  parseUpdateSchedule,
  type CreateScheduleInput,
  type ItemType,
  type Schedule,
  type ScheduleItem,
  type ScheduleItemInput,
  type ScheduleState,
  type UpdateScheduleInput,
} from './schedule.ts';
export {
  SchedulingService,
  type ApprovalOutcome,
  type Caller as ServiceCaller,
  type SchedulingServiceOptions,
  type ValidationReport,
} from './service.ts';
export {
  APPROVAL_EVENTS,
  applyAssetEvent,
  type ApprovalState,
  type MediaApproval,
} from './approvals.ts';
export {
  clock,
  validateReel,
  type IssueKind,
  type ReelAvailability,
  type Severity,
  type ValidationIssue,
} from './validation.ts';
export { mcrListSerializer } from './mcrlist.ts';
export {
  parseTvFormat,
  playlistClips,
  PlaylistRefusal,
  type PlaylistClip,
  type PlaylistGuids,
  type PlaylistInput,
  type PlaylistProblem,
  type PlaylistProblemReason,
  type PlaylistSerializer,
  type PlayoutMedia,
  type TvFormat,
} from './playlist.ts';
export { PLAYLIST_SERIALIZERS } from './serializers.ts';
export { airGate, type AirBlock, type AirBlockReason, type AirGateResult } from './air-gate.ts';
export {
  DEFAULT_RENDITION,
  fakeAvailability,
  hsmAvailability,
  renditionKey,
  type AvailabilitySource,
  type RenditionQuery,
  type RenditionState,
} from './availability.ts';
export {
  EXPORT_FORMATS,
  fakeDestinations,
  hsmDestinations,
  parseExportProfileInput,
  PATH_STYLES,
  playoutRootProblem,
  type DestinationSource,
  type DestinationView,
  type ExportFormat,
  type ExportProfile,
  type ExportProfileInput,
  type PathRewrite,
  type PathStyle,
} from './export-profiles.ts';
export {
  fakePlayout,
  hsmPlayout,
  playoutMedia,
  PlayoutRefusal,
  type PlayoutExportRequest,
  type PlayoutFile,
  type PlayoutFilesRequest,
  type PlayoutTransport,
} from './playout.ts';
export {
  exportRecordView,
  HAND_OVER_GRACE_MS,
  HAND_OVER_LIMIT_MS,
  parseSendToAir,
  type ExportRecord,
  type ExportRecordState,
  type SendToAirInput,
} from './sending.ts';
export {
  SCHEDULING_SETTINGS_AREA,
  schedulingSettings,
  schedulingSettingsAdmin,
} from './settings.ts';
export {
  ASSET_EVENTS_PATTERN,
  PLAYOUT_EVENTS_PATTERN,
  RUNDOWNS_PATTERN,
  startApprovalConsumer,
  startPlayoutConsumer,
  startRundownConsumer,
} from './consumer.ts';
export {
  parseCopyRequest,
  planCopy,
  type CopyMode,
  type CopyPlan,
  type CopyRequest,
} from './copy.ts';
export {
  covered,
  governingWindows,
  parseRightsWindowInput,
  type RightsWindow,
  type RightsWindowInput,
} from './rights.ts';
export type { ScheduleStore, ScheduleTx } from './store.ts';
export { sqliteScheduleStore, sqliteMigrations } from './store-sqlite.ts';
export { pgScheduleStore, pgMigrations } from './store-pg.ts';
export { scheduleStoreConformance, type ScheduleStoreHarness } from './store-conformance.ts';
