// GENERATED FROM docs/architecture/openapi/mts.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: MTS's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

/**
 * Every operation in mts.yaml: method, the path as the gateway serves it, and its path
 * parameters. Studio's `ApiClient` builds each request from one of these entries.
 */
export const MtsOperations = {
  /** The queue's depth - jobs a worker could lease now plus jobs running; one worker per job */
  getQueueDepth: { method: 'GET', path: '/scaling/depth', params: [] },
  /** The caller's channel's jobs, oldest first, optionally one asset's */
  listJobs: { method: 'GET', path: '/api/v1/jobs', params: [] },
  /** Enqueue a transcode job (normally a broker command from BMS/RIM) */
  enqueueJob: { method: 'POST', path: '/api/v1/jobs', params: [] },
  /** Job status, progress and — once completed — its renditions. Another channel's job is 404. */
  getJob: { method: 'GET', path: '/api/v1/jobs/{id}', params: ['id'] },
  /** The profiles the caller's channel resolves against — its own and the platform-wide ones (config:read) */
  listProfiles: { method: 'GET', path: '/api/v1/profiles', params: [] },
  /** Create a profile; the same id as a built-in preset redefines it for the channel (config:admin) */
  createProfile: { method: 'POST', path: '/api/v1/profiles', params: [] },
  /** One profile (config:read) */
  getProfile: { method: 'GET', path: '/api/v1/profiles/{id}', params: ['id'] },
  /** Replace a profile; `version` must be the current one, or 409 (config:admin) */
  replaceProfile: { method: 'PUT', path: '/api/v1/profiles/{id}', params: ['id'] },
  /** Current worker topology (for dashboards) */
  getWorkers: { method: 'GET', path: '/api/v1/workers', params: [] },
} as const;

export type MtsOperation = keyof typeof MtsOperations;
