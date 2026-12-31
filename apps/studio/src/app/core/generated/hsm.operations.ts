// GENERATED FROM docs/architecture/openapi/hsm.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: HSM's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

/**
 * Every operation in hsm.yaml: method, the path as the gateway serves it, and its path
 * parameters. Studio's `ApiClient` builds each request from one of these entries.
 */
export const HsmOperations = {
  /** Where an asset's files are, with their replicas (asset:read on the files group) */
  getAssetLocation: { method: 'GET', path: '/api/v1/assets/{id}/location', params: ['id'] },
  /** Bring an asset's files back online; returns an ETA (asset:restore on the files group) */
  requestRestore: { method: 'POST', path: '/api/v1/assets/{id}/restore', params: ['id'] },
  /** The channel's restore requests, newest first (asset:read on files) */
  listRestores: { method: 'GET', path: '/api/v1/restores', params: [] },
  /** One restore request, in the caller's channel (asset:read on files) */
  getRestore: { method: 'GET', path: '/api/v1/restores/{id}', params: ['id'] },
  /** An operation's state and progress, in the caller's channel (asset:read on files) */
  getOperation: { method: 'GET', path: '/api/v1/operations/{id}', params: ['id'] },
  /** The channel's storage targets and the platform-wide ones (storage:admin) */
  listStorageTargets: { method: 'GET', path: '/api/v1/storage-targets', params: [] },
  /** A new storage target (storage:admin; audited) */
  createStorageTarget: { method: 'POST', path: '/api/v1/storage-targets', params: [] },
  /** One storage target (storage:admin) */
  getStorageTarget: { method: 'GET', path: '/api/v1/storage-targets/{id}', params: ['id'] },
  /** Replace a target's settings over the version read (compare-and-set; audited) */
  updateStorageTarget: { method: 'PUT', path: '/api/v1/storage-targets/{id}', params: ['id'] },
  /** The channel's tier policies (storage:admin) */
  listTierPolicies: { method: 'GET', path: '/api/v1/tier-policies', params: [] },
  /** A new tier policy for the channel (storage:admin; audited) */
  createTierPolicy: { method: 'POST', path: '/api/v1/tier-policies', params: [] },
  /** One tier policy (storage:admin) */
  getTierPolicy: { method: 'GET', path: '/api/v1/tier-policies/{id}', params: ['id'] },
  /** Replace a policy over the version read (compare-and-set; audited) */
  updateTierPolicy: { method: 'PUT', path: '/api/v1/tier-policies/{id}', params: ['id'] },
  /** A producer places a file's bytes (signed over the body's SHA-256; streamed) */
  placeFile: {
    method: 'PUT',
    path: '/internal/v1/assets/{assetId}/files/{kind}',
    params: ['assetId', 'kind'],
  },
  /** A live file's bytes, for a producer reading an input (signed); the digest in x-atlas-sha256 */
  readFileContent: {
    method: 'GET',
    path: '/internal/v1/assets/{assetId}/files/{kind}/content',
    params: ['assetId', 'kind'],
  },
  /** A file's bytes for a BROWSER, through a URL MAM signed — ADR-0012 */
  readMedia: { method: 'GET', path: '/media/v1/{assetId}/{kind}', params: ['assetId', 'kind'] },
  /** Where each asked-for rendition is: its channel, tier and status, or none (signed; read-only) */
  fileAvailability: { method: 'POST', path: '/internal/v1/availability', params: [] },
  /** Every HSM setting, resolved for the caller, with the rows behind it (config:read or config:admin) */
  getHsmSettings: { method: 'GET', path: '/api/v1/settings/hsm', params: [] },
  /** Set one level — compare-and-set on version, validated from the descriptor (and each export destination's root against the storage mount), audited and announced (config.changed) in one transaction. export.destinations is deployment-only. */
  putHsmSetting: { method: 'PUT', path: '/api/v1/settings/hsm/{key}', params: ['key'] },
  /** Reset one level to inherited — the same permission and compare-and-set as a write */
  resetHsmSetting: { method: 'DELETE', path: '/api/v1/settings/hsm/{key}', params: ['key'] },
  /** The control-room export allow-list: each destination's name and channels (signed; read-only) */
  exportDestinations: { method: 'GET', path: '/internal/v1/export-destinations', params: [] },
  /** Each file as a playout will find it: its path there, and what was measured of it (signed; read-only) */
  playoutFiles: { method: 'POST', path: '/internal/v1/playout/files', params: [] },
  /** Queue a copy, move or delete (signed; idempotent by the caller's id) */
  requestFileOperation: { method: 'POST', path: '/internal/v1/files/operations', params: [] },
  /** An operation's state and progress (signed) */
  getOperationInternal: { method: 'GET', path: '/internal/v1/operations/{id}', params: ['id'] },
  /** Carry a schedule's playlist, and every file it names, to a control room (signed with an export key; idempotent by the caller's id) */
  createPlayoutExport: { method: 'POST', path: '/internal/v1/playout/exports', params: [] },
} as const;

export type HsmOperation = keyof typeof HsmOperations;
