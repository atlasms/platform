// The counting behind the reports (EP-41.1, EP-41.3), as SQL — written once, for both databases.
//
// The two differ in how they read JSON, find a bucket and measure a span; everything else is the same
// text, so a report cannot mean one thing on the test double and another in production. The reports'
// conformance cases (store-conformance.ts) run on both.

import type {
  ActivityRow,
  IngestRow,
  RenditionRow,
  ReportQueries,
  RestoreRow,
  TranscodeRow,
  UserRow,
} from './reports.ts';

export interface ReportDialect {
  /** The n-th parameter, 1-based. */
  p: (n: number) => string;
  /** A field of a JSON column, by path, as text. */
  text: (json: string, ...path: string[]) => string;
  /** The same as a number; null when it is not one: a report must not fail on one odd event. */
  num: (json: string, ...path: string[]) => string;
  /** Whether a field is `true`. */
  yes: (json: string, key: string) => string;
  /** The 1-based bucket `at` is in, for the edges in parameter `n`. */
  bucket: (at: string, n: number) => string;
  /** `FROM` one row per element of the payload's `renditions`, as `r.value`. */
  renditions: (payload: string) => string;
  /** Seconds from one instant to a later one. */
  seconds: (from: string, to: string) => string;
  /** An instant as the ISO string the platform writes. */
  iso: (at: string) => string;
  run: (sql: string, params: unknown[]) => Promise<Record<string, unknown>[]>;
  /** An instant and a list of them, as parameters. */
  edgesParam: (edges: readonly string[]) => unknown;
}

/** How long before the period a job that ends in it may have started. */
const LONGEST_JOB_MS = 7 * 86_400_000;

const count = (v: unknown): number => Number(v ?? 0);
const amount = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));

export function reportQueries(d: ReportDialect): ReportQueries {
  const payload = 'e.payload';
  // The log is `e`. Parameters: 1 the channel, 2 the period's start, 3 its end, 4 every edge.
  const inPeriod = `e.channel_id = ${d.p(1)} AND e.occurred_at >= ${d.p(2)} AND e.occurred_at < ${d.p(3)}`;
  const bucket = `${d.bucket('e.occurred_at', 4)} - 1`;
  const params = (channelId: string, edges: readonly string[]): unknown[] => [
    channelId,
    edges[0],
    edges.at(-1),
    d.edgesParam(edges),
  ];
  const of = (type: string): string => `SUM(CASE WHEN e.type = '${type}' THEN 1 ELSE 0 END)`;
  const alert = (kind: string): string =>
    `SUM(CASE WHEN ${d.text(payload, 'kind')} = '${kind}' THEN 1 ELSE 0 END)`;

  return {
    async ingest(channelId, edges) {
      const rows = await d.run(
        `SELECT ${bucket} AS bucket,
                COALESCE(${d.text(payload, 'sourceKind')}, 'unknown') AS source,
                ${of('ingest.accepted')} AS accepted, ${of('ingest.rejected')} AS refused,
                SUM(CASE WHEN e.type = 'ingest.rejected' AND ${d.yes(payload, 'quarantined')}
                         THEN 1 ELSE 0 END) AS quarantined,
                SUM(${d.num(payload, 'sizeBytes')}) AS size_bytes,
                SUM(${d.num(payload, 'technicalMetadata', 'durationSec')}) AS duration_sec
           FROM audit_events e
          WHERE ${inPeriod} AND e.type IN ('ingest.accepted', 'ingest.rejected')
          GROUP BY 1, 2`,
        params(channelId, edges),
      );
      return rows.map((r): IngestRow => ({
        bucket: count(r['bucket']),
        source: String(r['source']),
        accepted: count(r['accepted']),
        // A held file says `ingest.rejected` when it is held, and again if a person refuses it.
        rejected: count(r['refused']) - count(r['quarantined']),
        quarantined: count(r['quarantined']),
        sizeBytes: amount(r['size_bytes']),
        durationSec: amount(r['duration_sec']),
      }));
    },

    async transcodes(channelId, edges) {
      // A job's work is from its last start before it ended: an attempt that failed and was tried
      // again is not time this one took.
      const rows = await d.run(
        `WITH ended AS (
           SELECT e.message_id, ${bucket} AS bucket, e.type, e.occurred_at,
                  ${d.text(payload, 'jobId')} AS job,
                  (SELECT COUNT(*) FROM ${d.renditions(payload)}) AS renditions,
                  (SELECT SUM(${d.num('r.value', 'sizeBytes')}) FROM ${d.renditions(payload)}) AS size_bytes,
                  (SELECT MAX(${d.num('r.value', 'durationSec')}) FROM ${d.renditions(payload)}) AS media_sec
             FROM audit_events e
            WHERE ${inPeriod} AND e.type IN ('transcode.completed', 'transcode.failed')
         ), begun AS (
           SELECT ended.message_id, MAX(e.occurred_at) AS started_at
             FROM ended JOIN audit_events e
               ON e.channel_id = ${d.p(1)} AND e.type = 'transcode.started'
              AND e.occurred_at >= ${d.p(5)} AND e.occurred_at <= ended.occurred_at
              AND ${d.text(payload, 'jobId')} = ended.job
            WHERE ended.type = 'transcode.completed'
            GROUP BY ended.message_id
         ), timed AS (
           SELECT ended.*, ${d.seconds('begun.started_at', 'ended.occurred_at')} AS work_sec
             FROM ended LEFT JOIN begun ON begun.message_id = ended.message_id
         )
         SELECT bucket,
                SUM(CASE WHEN type = 'transcode.completed' THEN 1 ELSE 0 END) AS completed,
                SUM(CASE WHEN type = 'transcode.failed' THEN 1 ELSE 0 END) AS failed,
                SUM(renditions) AS renditions, SUM(size_bytes) AS size_bytes,
                COUNT(work_sec) AS timed, SUM(work_sec) AS work_sec, MAX(work_sec) AS longest_sec,
                SUM(CASE WHEN work_sec IS NOT NULL THEN media_sec END) AS media_sec
           FROM timed GROUP BY bucket`,
        [
          ...params(channelId, edges),
          new Date(Date.parse(edges[0]!) - LONGEST_JOB_MS).toISOString(),
        ],
      );
      return rows.map((r): TranscodeRow => ({
        bucket: count(r['bucket']),
        completed: count(r['completed']),
        failed: count(r['failed']),
        renditions: count(r['renditions']),
        sizeBytes: amount(r['size_bytes']),
        timed: count(r['timed']),
        workSec: amount(r['work_sec']),
        longestSec: amount(r['longest_sec']),
        mediaSec: amount(r['media_sec']),
      }));
    },

    async renditions(channelId, edges) {
      const rows = await d.run(
        `SELECT COALESCE(${d.text('r.value', 'kind')}, 'unknown') AS kind, COUNT(*) AS renditions,
                SUM(${d.num('r.value', 'sizeBytes')}) AS size_bytes
           FROM audit_events e, ${d.renditions(payload)}
          WHERE ${inPeriod} AND e.type = 'transcode.completed'
          GROUP BY 1`,
        params(channelId, edges).slice(0, 3),
      );
      return rows.map((r): RenditionRow => ({
        kind: String(r['kind']),
        renditions: count(r['renditions']),
        sizeBytes: amount(r['size_bytes']),
      }));
    },

    async restores(channelId, edges) {
      const took = d.num(payload, 'durationSeconds');
      const rows = await d.run(
        `SELECT ${bucket} AS bucket, ${of('restore.completed')} AS completed,
                ${alert('restore-failed')} AS failed, ${alert('restore-eta-breach')} AS overdue,
                SUM(${d.num(payload, 'sizeBytes')}) AS size_bytes,
                COUNT(${took}) AS timed, SUM(${took}) AS total_sec, MAX(${took}) AS longest_sec
           FROM audit_events e
          WHERE ${inPeriod}
            AND (e.type = 'restore.completed' OR (e.type = 'alert.raised'
                 AND ${d.text(payload, 'kind')} IN ('restore-failed', 'restore-eta-breach')))
          GROUP BY 1`,
        params(channelId, edges),
      );
      return rows.map((r): RestoreRow => ({
        bucket: count(r['bucket']),
        completed: count(r['completed']),
        failed: count(r['failed']),
        overdue: count(r['overdue']),
        sizeBytes: amount(r['size_bytes']),
        timed: count(r['timed']),
        totalSec: amount(r['total_sec']),
        longestSec: amount(r['longest_sec']),
      }));
    },

    async users(channelId, edges) {
      // `audit.recorded` alone: every change makes exactly one, whatever else it announces.
      const rows = await d.run(
        `SELECT ${bucket} AS bucket, e.actor_id AS user_id, COUNT(*) AS changes,
                ${d.iso('MAX(e.occurred_at)')} AS last_at
           FROM audit_events e
          WHERE ${inPeriod} AND e.type = 'audit.recorded' AND e.actor_kind = 'user'
            AND e.actor_id IS NOT NULL
          GROUP BY 1, 2`,
        params(channelId, edges),
      );
      return rows.map((r): UserRow => ({
        bucket: count(r['bucket']),
        userId: String(r['user_id']),
        changes: count(r['changes']),
        lastAt: String(r['last_at']),
      }));
    },

    async activity(channelId, edges) {
      const entity = `CASE WHEN e.type = 'audit.recorded' THEN ${d.text(payload, 'entityType')} END`;
      const rows = await d.run(
        `SELECT ${bucket} AS bucket, e.type AS type, ${entity} AS entity_type, COUNT(*) AS events
           FROM audit_events e WHERE ${inPeriod} GROUP BY 1, 2, 3`,
        params(channelId, edges),
      );
      return rows.map((r): ActivityRow => ({
        bucket: count(r['bucket']),
        type: String(r['type']),
        ...(typeof r['entity_type'] === 'string' ? { entityType: r['entity_type'] } : {}),
        events: count(r['events']),
      }));
    },
  };
}
