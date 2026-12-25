import type { IngestJob } from '../../../core/generated/rim.types.ts';

/** Who each watcher and recorder is, by id — what names a job's source. */
export interface SourceNames {
  readonly watchers: ReadonlyMap<string, string>;
  readonly recorders: ReadonlyMap<string, string>;
}

export const NO_SOURCE_NAMES: SourceNames = { watchers: new Map(), recorders: new Map() };

/** A job's mark: where it came from — an upload, a watched folder, a recorder. */
export function sourceIcon(job: IngestJob): string {
  if (job.sourceKind === 'watch') return 'codicon-eye';
  if (job.sourceKind === 'recorder') return 'codicon-record';
  return 'codicon-cloud-upload';
}

/**
 * Where a job came from, in words: the web upload; a watcher by NAME when this session may list
 * watchers, "Folder watcher" when it may not; the raw id for a kind Studio does not know yet.
 */
export function sourceLabel(
  job: IngestJob,
  names: SourceNames,
  t: (key: string) => string,
): string {
  if (job.sourceKind === 'upload') return t('ingest.source.upload');
  if (job.sourceKind === 'watch') {
    return (job.source ? names.watchers.get(job.source) : undefined) ?? t('ingest.source.watch');
  }
  if (job.sourceKind === 'recorder') {
    return (
      (job.source ? names.recorders.get(job.source) : undefined) ?? t('ingest.source.recorder')
    );
  }
  return job.source || '—';
}

/** `h264 1920×1080 16:9 25 fps · aac 2ch · 12.5 s` — whatever of it is known. */
export function formatTech(tech: NonNullable<IngestJob['technicalMetadata']>): string {
  const picture = [
    tech.videoCodec,
    tech.width && tech.height ? `${tech.width}×${tech.height}` : undefined,
    tech.aspectRatio,
    tech.frameRate ? `${tech.frameRate} fps` : undefined,
  ].filter(Boolean);
  const sound = [
    tech.audioCodec,
    tech.audioChannels ? `${tech.audioChannels}ch` : undefined,
  ].filter(Boolean);
  const parts = [
    tech.container,
    picture.length ? picture.join(' ') : undefined,
    sound.length ? sound.join(' ') : undefined,
    tech.durationSec !== undefined ? `${tech.durationSec} s` : undefined,
  ].filter(Boolean);
  return parts.join(' · ');
}

/** Both size and source are optional in the contract: an em dash says "not known yet". */
export function formatSize(bytes: number | undefined): string {
  if (bytes === undefined) return '—';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}
