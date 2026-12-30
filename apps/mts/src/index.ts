// The service's public surface — what a test imports, and what `main.ts` wires.
export { buildMtsApp, callerOf, INTERNAL_HEADERS, type Caller, type MtsAppOptions } from './app.ts';
export {
  JOB_STATES,
  canTransition,
  renditionsFor,
  type JobState,
  type RenderClip,
  type RenderSpec,
  type RenditionResult,
  type TranscodeJob,
} from './job.ts';
export {
  RENDER_SOURCE_KINDS,
  parseRenditionRef,
  renderArgs,
  renderRefusal,
  timelineSec,
} from './render.ts';
export {
  BUILT_IN_PRESETS,
  presetById,
  unknownPresets,
  type Preset,
  type PresetRequires,
} from './preset.ts';
export {
  planFilmstrip,
  filmstripFilter,
  filmstripVtt,
  vttTimestamp,
  FILMSTRIP_SPRITE_NAME,
  type FilmstripSpec,
  type FilmstripPlan,
} from './filmstrip.ts';
export {
  DEFAULT_MAX_ATTEMPTS,
  DEFAULT_RETRY_BASE_MS,
  FIRST_RENDITIONS,
  MtsService,
  type Caller as ServiceCaller,
  type EnqueueInput,
  type MtsOptions,
  type RunOutcome,
} from './service.ts';
export {
  JOB_CREATE_PATTERN,
  runWorker,
  startJobConsumer,
  startIngestConsumer,
  startRenderConsumer,
  INGEST_ACCEPTED_PATTERN,
  RENDER_REQUESTED_PATTERN,
  type IngestConsumerOptions,
  type JobConsumerOptions,
  type WorkerOptions,
} from './jobs.ts';
export { type JobQuery, type JobStore, type JobTx } from './store.ts';
export { sqliteJobStore, sqliteMigrations } from './store-sqlite.ts';
export { pgJobStore, pgMigrations } from './store-pg.ts';
export {
  DEFAULT_GRACE_MS,
  DEFAULT_TRANSCODE_TIMEOUT_MS,
  TranscodeRefusal,
  ffmpegTranscoder,
  outputTechnicalOf,
  parseFrameRate,
  progressReader,
  type FfmpegOptions,
  type OutputTechnical,
  type Transcoder,
  type TranscodeInput,
  type TranscodeOutput,
  type TranscodeSpec,
} from './transcoder.ts';
export { fakeTranscoder, type FakeTranscoder } from './transcoder-fake.ts';
export {
  AUDIO_CODECS,
  CHROMAS,
  CONTAINERS,
  FITS,
  FRAME_RATES,
  GPUS,
  PROFILE_KINDS,
  SAMPLE_RATES,
  SCANS,
  VIDEO_CODECS,
  compileProfile,
  gpuEncoderFor,
  profileErrors,
  type CompiledProfile,
  type ProfileInput,
  type TranscodeProfile,
} from './profile.ts';
export {
  hsmFileStore,
  memoryFileStore,
  type Fetched,
  type FileStore,
  type Placed,
  type PlacementMeta,
} from '@atlas/hsm-client';
