import { Injectable, inject } from '@angular/core';
import { ApiClient } from './api-client.ts';
import type {
  AuditPage,
  History,
  LogQuery,
  RetentionPolicy,
  RetentionPolicyInput,
} from './generated/logging.types.ts';
import { LoggingAnalyticsOperations as ops } from './generated/logging.operations.ts';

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

  retention() {
    return this.api.call(ops.getRetentionPolicy).as<RetentionPolicy>();
  }

  putRetention(input: RetentionPolicyInput) {
    return this.api.call(ops.putRetentionPolicy, { body: input }).as<RetentionPolicy>();
  }
}
