// GENERATED FROM docs/architecture/openapi/logging-analytics.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: Logging's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

/**
 * Every operation in logging-analytics.yaml: method, the path as the gateway serves it, and its path
 * parameters. Studio's `ApiClient` builds each request from one of these entries.
 */
export const LoggingAnalyticsOperations = {
  /** Browse the audit log (permission-filtered, FR-LOG-2; scope logs:read) */
  browseLogs: { method: 'GET', path: '/api/v1/logs', params: [] },
  /** The same browse, with the filter as JSON (scope logs:read) */
  queryLogs: { method: 'POST', path: '/api/v1/logs/query', params: [] },
  /** The revision timeline of one entity (design §6.4; scope logs:read AND <entityType>:read) */
  getHistory: {
    method: 'GET',
    path: '/api/v1/history/{entityType}/{id}',
    params: ['entityType', 'id'],
  },
  /** What changed between two revisions of one entity (EP-41.2; read as its history is) */
  getHistoryDiff: {
    method: 'GET',
    path: '/api/v1/history/{entityType}/{id}/diff',
    params: ['entityType', 'id'],
  },
  /** The channel's activity as counts, for dashboards (EP-41.3; scope ops:read) */
  getMetrics: { method: 'GET', path: '/api/v1/metrics', params: [] },
  /** A report on the channel over a period (EP-41.1; scope analytics:read) */
  getReport: { method: 'GET', path: '/api/v1/reports/{name}', params: ['name'] },
  /** The caller's channel's retention policy, or the defaults (scope compliance:admin) */
  getRetentionPolicy: { method: 'GET', path: '/api/v1/retention-policies', params: [] },
  /** Replace the caller's channel's retention policy (scope compliance:admin) */
  putRetentionPolicy: { method: 'PUT', path: '/api/v1/retention-policies', params: [] },
  /** List log-visibility rules */
  listVisibilityRules: { method: 'GET', path: '/api/v1/visibility-rules', params: [] },
  /** Create a visibility rule (scope compliance:admin) */
  createVisibilityRule: { method: 'POST', path: '/api/v1/visibility-rules', params: [] },
} as const;

export type LoggingAnalyticsOperation = keyof typeof LoggingAnalyticsOperations;
