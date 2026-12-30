// Reports and statistics (EP-41.1, EP-41.3; logging-analytics.md §6.2): what happened in a channel
// over a period, as numbers — in time buckets for a chart, in total, and by one thing that matters.
//
// They read the audit log itself, in Postgres: it holds every event with its payload, for as long as
// records are kept. The search index does not (its payloads are not indexed, on purpose, and it holds
// the hot window only). The counting is the database's (report-queries.ts); this file decides the
// period, asks, and turns rows into a report.

import {
  addDays,
  isTimeZone,
  localDateOf,
  localToUtc,
  offsetAt,
  ValidationError,
} from '@atlas/service-kit';

export const REPORT_NAMES = [
  'ingest-volume',
  'transcode-throughput',
  'restore-times',
  'user-activity',
] as const;
export type ReportName = (typeof REPORT_NAMES)[number];
export type BucketUnit = 'hour' | 'day';

/** Absent (null) is not zero: an average of nothing, a size no event said. */
export type Values = Record<string, number | null>;

export interface Report {
  name: string;
  channelId: string;
  from: string;
  to: string;
  bucket: BucketUnit;
  timeZone: string;
  totals: Values;
  /** In order, none left out: an empty hour is a zero on the chart, not a gap. */
  buckets: { start: string; values: Values }[];
  breakdown?: { by: string; rows: { key: string; values: Values; lastAt?: string }[] };
}

// --- the period -------------------------------------------------------------------------------------

/** Three months of days, two weeks of hours; a year of days is still a chart. */
export const MAX_BUCKETS = 400;
/** A breakdown is a table and a few bars, not an export. The rest are in the totals. */
export const MAX_ROWS = 200;
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const DEFAULT_PERIOD = 30 * DAY;

export interface Period {
  bucket: BucketUnit;
  timeZone: string;
  /** Every bucket's start, and the end of the last: n buckets are n + 1 edges. */
  edges: string[];
}

/** `from`, `to`, `bucket` and `timeZone` of the query string, with every mistake named at once. */
export function parsePeriod(raw: Record<string, unknown>, now: Date): Period {
  const errors: string[] = [];
  const instant = (key: string, fallback: number): number => {
    const v = raw[key];
    if (v === undefined || v === '') return fallback;
    const at = typeof v === 'string' && /^\d{4}-\d{2}-\d{2}T/.test(v) ? Date.parse(v) : NaN;
    if (Number.isNaN(at)) errors.push(`${key} must be a date-time, such as 2026-06-01T00:00:00Z`);
    return at;
  };
  const to = instant('to', now.getTime());
  const from = instant('from', to - DEFAULT_PERIOD);
  if (from >= to) errors.push('from must be before to');
  const timeZone = raw['timeZone'] ?? 'UTC';
  if (!isTimeZone(timeZone)) {
    errors.push('timeZone must be an IANA zone, such as Europe/London');
  }
  const bucket = raw['bucket'] ?? (to - from <= 2 * DAY ? 'hour' : 'day');
  if (bucket !== 'hour' && bucket !== 'day') errors.push('bucket must be hour or day');
  else if ((to - from) / (bucket === 'hour' ? HOUR : DAY) > MAX_BUCKETS - 1) {
    errors.push(`the period is more than ${MAX_BUCKETS} ${bucket}s; ask for less`);
  }
  if (errors.length > 0) throw new ValidationError(errors.join('; '));
  return {
    bucket: bucket as BucketUnit,
    timeZone: timeZone as string,
    edges: bucketEdges(from, to, bucket as BucketUnit, timeZone as string).map((ms) =>
      new Date(ms).toISOString(),
    ),
  };
}

/**
 * The period cut at every local hour or midnight inside it. The first and last buckets are as short
 * as the period makes them, and a day the clocks change on is 23 or 25 hours, as it was lived.
 */
export function bucketEdges(from: number, to: number, unit: BucketUnit, zone: string): number[] {
  const edges = [from];
  const add = (at: number): boolean => {
    if (at >= to) return false;
    if (at > edges.at(-1)!) edges.push(at);
    return true;
  };
  if (unit === 'day') {
    const first = localDateOf(zone, from);
    for (let n = 1; add(localToUtc(zone, addDays(first, n), 0)); n++);
  } else {
    // The local hour, where the zone is a half hour off UTC.
    const offset = offsetAt(zone, from);
    const start = Math.floor((from + offset) / HOUR) * HOUR - offset;
    for (let n = 1; add(start + n * HOUR); n++);
  }
  edges.push(to);
  return edges;
}

// --- what the database answers -----------------------------------------------------------------------

/** `bucket` is the 0-based index of a bucket of the period asked about. */
export interface IngestRow {
  bucket: number;
  source: string;
  accepted: number;
  /** Refused for good, by a rule or by a person. */
  rejected: number;
  /** Held for a person to decide: each is accepted or rejected later, and counted there too. */
  quarantined: number;
  sizeBytes: number | null;
  durationSec: number | null;
}
export interface TranscodeRow {
  bucket: number;
  completed: number;
  failed: number;
  renditions: number;
  sizeBytes: number | null;
  /** Jobs whose start is in the log too, the seconds they took, and the media they made. */
  timed: number;
  workSec: number | null;
  longestSec: number | null;
  mediaSec: number | null;
}
export interface RenditionRow {
  kind: string;
  renditions: number;
  sizeBytes: number | null;
}
export interface RestoreRow {
  bucket: number;
  completed: number;
  failed: number;
  overdue: number;
  sizeBytes: number | null;
  timed: number;
  totalSec: number | null;
  longestSec: number | null;
}
export interface UserRow {
  bucket: number;
  userId: string;
  changes: number;
  lastAt: string;
}
export interface ActivityRow {
  bucket: number;
  type: string;
  /** Of an `audit.recorded`: what was changed. */
  entityType?: string;
  events: number;
}

/** The counting, in either database (report-queries.ts). `edges` as in {@link Period}. */
export interface ReportQueries {
  ingest(channelId: string, edges: readonly string[]): Promise<IngestRow[]>;
  transcodes(channelId: string, edges: readonly string[]): Promise<TranscodeRow[]>;
  renditions(channelId: string, edges: readonly string[]): Promise<RenditionRow[]>;
  restores(channelId: string, edges: readonly string[]): Promise<RestoreRow[]>;
  users(channelId: string, edges: readonly string[]): Promise<UserRow[]>;
  activity(channelId: string, edges: readonly string[]): Promise<ActivityRow[]>;
}

// --- the reports ------------------------------------------------------------------------------------

const sum = <T>(rows: readonly T[], of: (row: T) => number): number =>
  rows.reduce((n, r) => n + of(r), 0);
/** The sum of what was said, or null when nothing was. */
const known = <T>(rows: readonly T[], of: (row: T) => number | null): number | null => {
  const said = rows.map(of).filter((v): v is number => v !== null);
  return said.length > 0 ? said.reduce((n, v) => n + v, 0) : null;
};
const longest = <T>(rows: readonly T[], of: (row: T) => number | null): number | null => {
  const said = rows.map(of).filter((v): v is number => v !== null);
  return said.length > 0 ? Math.max(...said) : null;
};
const ratio = (a: number | null, b: number | null, digits: number): number | null =>
  a === null || b === null || b === 0 ? null : Number((a / b).toFixed(digits));

/** One report from its rows: `values` is asked of each bucket's rows, and of all of them. */
function assemble<T extends { bucket: number }>(
  name: string,
  channelId: string,
  period: Period,
  rows: readonly T[],
  values: (rows: readonly T[]) => Values,
): Report {
  const byBucket = new Map<number, T[]>();
  for (const row of rows) {
    const known = byBucket.get(row.bucket);
    if (known) known.push(row);
    else byBucket.set(row.bucket, [row]);
  }
  return {
    name,
    channelId,
    from: period.edges[0]!,
    to: period.edges.at(-1)!,
    bucket: period.bucket,
    timeZone: period.timeZone,
    totals: values(rows),
    buckets: period.edges
      .slice(0, -1)
      .map((start, i) => ({ start, values: values(byBucket.get(i) ?? []) })),
  };
}

/** Rows gathered by a key, the largest first. */
function broken<T>(
  by: string,
  rows: readonly T[],
  key: (row: T) => string,
  values: (rows: readonly T[]) => Values,
  rank: string,
  lastAt?: (rows: readonly T[]) => string,
): NonNullable<Report['breakdown']> {
  const groups = new Map<string, T[]>();
  for (const row of rows) {
    const k = key(row);
    const known = groups.get(k);
    if (known) known.push(row);
    else groups.set(k, [row]);
  }
  return {
    by,
    rows: [...groups]
      .map(([k, group]) => ({
        key: k,
        values: values(group),
        ...(lastAt ? { lastAt: lastAt(group) } : {}),
      }))
      .sort((a, b) => (b.values[rank] ?? 0) - (a.values[rank] ?? 0) || (a.key < b.key ? -1 : 1))
      .slice(0, MAX_ROWS),
  };
}

export async function runReport(
  queries: ReportQueries,
  name: ReportName,
  channelId: string,
  period: Period,
): Promise<Report> {
  const { edges } = period;
  switch (name) {
    case 'ingest-volume': {
      const rows = await queries.ingest(channelId, edges);
      const values = (of: readonly IngestRow[]): Values => ({
        accepted: sum(of, (r) => r.accepted),
        rejected: sum(of, (r) => r.rejected),
        quarantined: sum(of, (r) => r.quarantined),
        sizeBytes: known(of, (r) => r.sizeBytes),
        durationSec: known(of, (r) => r.durationSec),
      });
      return {
        ...assemble(name, channelId, period, rows, values),
        breakdown: broken('source', rows, (r) => r.source, values, 'accepted'),
      };
    }
    case 'transcode-throughput': {
      const [rows, renditions] = await Promise.all([
        queries.transcodes(channelId, edges),
        queries.renditions(channelId, edges),
      ]);
      return {
        ...assemble(name, channelId, period, rows, (of) => ({
          completed: sum(of, (r) => r.completed),
          failed: sum(of, (r) => r.failed),
          renditions: sum(of, (r) => r.renditions),
          sizeBytes: known(of, (r) => r.sizeBytes),
          averageSec: ratio(
            known(of, (r) => r.workSec),
            sum(of, (r) => r.timed),
            1,
          ),
          longestSec: longest(of, (r) => r.longestSec),
          // Seconds of media made for each second of work: 2 is twice as fast as it plays.
          speed: ratio(
            known(of, (r) => r.mediaSec),
            known(of, (r) => r.workSec),
            2,
          ),
        })),
        breakdown: broken(
          'rendition',
          renditions,
          (r) => r.kind,
          (of) => ({
            renditions: sum(of, (r) => r.renditions),
            sizeBytes: known(of, (r) => r.sizeBytes),
          }),
          'renditions',
        ),
      };
    }
    case 'restore-times':
      return assemble(
        name,
        channelId,
        period,
        await queries.restores(channelId, edges),
        (of: readonly RestoreRow[]) => ({
          completed: sum(of, (r) => r.completed),
          failed: sum(of, (r) => r.failed),
          overdue: sum(of, (r) => r.overdue),
          sizeBytes: known(of, (r) => r.sizeBytes),
          averageSec: ratio(
            known(of, (r) => r.totalSec),
            sum(of, (r) => r.timed),
            1,
          ),
          longestSec: longest(of, (r) => r.longestSec),
        }),
      );
    case 'user-activity': {
      const rows = await queries.users(channelId, edges);
      return {
        ...assemble(name, channelId, period, rows, (of) => ({
          changes: sum(of, (r) => r.changes),
          users: new Set(of.map((r) => r.userId)).size,
        })),
        breakdown: broken(
          'user',
          rows,
          (r) => r.userId,
          (of) => ({ changes: sum(of, (r) => r.changes) }),
          'changes',
          (of) => of.reduce((last, r) => (r.lastAt > last ? r.lastAt : last), ''),
        ),
      };
    }
  }
}

/**
 * The channel's activity (`GET /metrics`), counted only over what `mayRead` says the caller could
 * read in the log itself. The database counts per type and the rule is asked per type, so an event
 * nobody may show them is not in a total either.
 */
export async function runStatistics(
  queries: ReportQueries,
  channelId: string,
  period: Period,
  mayRead: (type: string, entityType: string | undefined) => boolean,
): Promise<Report> {
  const rows = (await queries.activity(channelId, period.edges)).filter((r) =>
    mayRead(r.type, r.entityType),
  );
  const values = (of: readonly ActivityRow[]): Values => ({
    events: sum(of, (r) => r.events),
    changes: sum(of, (r) => (r.type === 'audit.recorded' ? r.events : 0)),
    failures: sum(of, (r) => (r.type.endsWith('.failed') ? r.events : 0)),
    alerts: sum(of, (r) => (r.type === 'alert.raised' ? r.events : 0)),
  });
  return {
    ...assemble('activity', channelId, period, rows, values),
    breakdown: broken(
      'subject',
      rows,
      (r) => r.entityType ?? r.type.split('.')[0]!,
      values,
      'events',
    ),
  };
}
