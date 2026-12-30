import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client.ts';
import type {
  AuditPage,
  History,
  HistoryDiff,
  LogQuery,
  Report,
  RetentionPolicy,
  RetentionPolicyInput,
} from './generated/logging.types.ts';
import { LoggingAnalyticsOperations as ops } from './generated/logging.operations.ts';

/** The period a report is asked about, and how it is cut. */
export interface ReportQuery {
  from: string;
  to: string;
  bucket: 'hour' | 'day';
  /** The IANA zone whose midnights and hours cut it. */
  timeZone: string;
}

/**
 * The logging service through the gateway (EP-19): the permission-filtered log browse, one
 * entity's revision history, and the channel's retention policy. Logging decides what a caller may
 * read — an entry Studio is not shown is one the caller holds no grant for, not one it hid.
 */
@Injectable({ providedIn: 'root' })
export class LogsService {
  private readonly api = inject(ApiClient);

  /** One page of the log, newest first; `nextCursor` goes back as `before`. */
  browse(query: LogQuery) {
    return this.api.call(ops.queryLogs, { body: query }).as<AuditPage>();
  }

  /** Every revision of one entity, oldest first, each with its field-level delta. */
  history(entityType: string, id: string) {
    return this.api.call(ops.getHistory, { params: { entityType, id } }).as<History>();
  }

  /** What changed between two of its revisions (EP-41.2); `from` 0 is before it was made. */
  historyDiff(entityType: string, id: string, from: number, to: number) {
    return this.api
      .call(ops.getHistoryDiff, { params: { entityType, id }, query: { from, to } })
      .as<HistoryDiff>();
  }

  /** One of the channel's reports over a period (EP-41.1), or `activity`, its statistics (EP-41.3). */
  report(name: string, query: ReportQuery) {
    const asked = { query: { ...query } };
    const call =
      name === 'activity'
        ? this.api.call(ops.getMetrics, asked)
        : this.api.call(ops.getReport, { params: { name }, ...asked });
    return call.as<Report>();
  }

  retention() {
    return this.api.call(ops.getRetentionPolicy).as<RetentionPolicy>();
  }

  putRetention(input: RetentionPolicyInput) {
    return this.api.call(ops.putRetentionPolicy, { body: input }).as<RetentionPolicy>();
  }
}
