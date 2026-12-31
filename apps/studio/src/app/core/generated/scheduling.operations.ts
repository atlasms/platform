// GENERATED FROM docs/architecture/openapi/scheduling.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: Scheduling's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

/**
 * Every operation in scheduling.yaml: method, the path as the gateway serves it, and its path
 * parameters. Studio's `ApiClient` builds each request from one of these entries.
 */
export const SchedulingOperations = {
  /** The channel's program tables (scope schedule:read) */
  listSchedules: { method: 'GET', path: '/api/v1/schedules', params: [] },
  /** Create a program table for a broadcast day (scope schedule:write) */
  createSchedule: { method: 'POST', path: '/api/v1/schedules', params: [] },
  /** A program table with its reel (scope schedule:read) */
  getSchedule: { method: 'GET', path: '/api/v1/schedules/{id}', params: ['id'] },
  /** Change the header — timezone, notes (scope schedule:write) */
  updateSchedule: { method: 'PATCH', path: '/api/v1/schedules/{id}', params: ['id'] },
  /** The reel, in order (scope schedule:read) */
  listScheduleItems: { method: 'GET', path: '/api/v1/schedules/{id}/items', params: ['id'] },
  /** Append one item (scope schedule:write) */
  addScheduleItem: { method: 'POST', path: '/api/v1/schedules/{id}/items', params: ['id'] },
  /** Replace the whole reel — the editor's save (scope schedule:write) */
  replaceScheduleItems: { method: 'PUT', path: '/api/v1/schedules/{id}/items', params: ['id'] },
  /** Change one item (scope schedule:write) */
  updateScheduleItem: {
    method: 'PATCH',
    path: '/api/v1/schedules/{id}/items/{itemId}',
    params: ['id', 'itemId'],
  },
  /** Remove one item, and its sub-schedule if it has one (scope schedule:write) */
  removeScheduleItem: {
    method: 'DELETE',
    path: '/api/v1/schedules/{id}/items/{itemId}',
    params: ['id', 'itemId'],
  },
  /** Copy a time-range of this reel onto another schedule, or itself (FR-SCH-13; scope schedule:read on the source, schedule:write on the target) */
  copySchedule: { method: 'POST', path: '/api/v1/schedules/{id}/copy', params: ['id'] },
  /** Validate the reel on demand (scope schedule:write; FR-SCH-2/3) */
  validateSchedule: { method: 'POST', path: '/api/v1/schedules/{id}/validate', params: ['id'] },
  /** Serialize the playlist and trigger HSM delivery (scope schedule:send; audited) */
  sendToAir: { method: 'POST', path: '/api/v1/schedules/{id}/send-to-air', params: ['id'] },
  /** Each time the schedule was sent to a control room, newest first (scope schedule:read) */
  listScheduleExports: { method: 'GET', path: '/api/v1/schedules/{id}/exports', params: ['id'] },
  /** Every Scheduling setting, resolved for the caller, with the rows behind it (config:read or config:admin) */
  getSchedulingSettings: { method: 'GET', path: '/api/v1/settings/scheduling', params: [] },
  /** Set one level — compare-and-set on version, validated from the descriptor, audited and announced (config.changed) in one transaction (config:admin at that level) */
  putSchedulingSetting: {
    method: 'PUT',
    path: '/api/v1/settings/scheduling/{key}',
    params: ['key'],
  },
  /** Reset one level to inherited — the same permission and compare-and-set as a write */
  resetSchedulingSetting: {
    method: 'DELETE',
    path: '/api/v1/settings/scheduling/{key}',
    params: ['key'],
  },
  /** The channel's rights windows, by validFrom (asset:read on the rights field group) */
  listRightsWindows: { method: 'GET', path: '/api/v1/rights-windows', params: [] },
  /** License an asset or a category for a period (asset:write on the rights field group; audited) */
  createRightsWindow: { method: 'POST', path: '/api/v1/rights-windows', params: [] },
  /** One rights window */
  getRightsWindow: { method: 'GET', path: '/api/v1/rights-windows/{id}', params: ['id'] },
  /** Replace a window's terms over the version read (compare-and-set; audited) */
  updateRightsWindow: { method: 'PUT', path: '/api/v1/rights-windows/{id}', params: ['id'] },
  /** Remove a window at the version read (compare-and-set; audited) */
  deleteRightsWindow: { method: 'DELETE', path: '/api/v1/rights-windows/{id}', params: ['id'] },
  /** The channel's export profiles, by name (schedule:read) */
  listExportProfiles: { method: 'GET', path: '/api/v1/export-profiles', params: [] },
  /** Define how a playlist leaves for the control room: format, destination, path rewrite (schedule:admin; audited) */
  createExportProfile: { method: 'POST', path: '/api/v1/export-profiles', params: [] },
  /** One export profile (schedule:read) */
  getExportProfile: { method: 'GET', path: '/api/v1/export-profiles/{id}', params: ['id'] },
  /** Replace a profile over the version read (schedule:admin; compare-and-set; audited) */
  updateExportProfile: { method: 'PUT', path: '/api/v1/export-profiles/{id}', params: ['id'] },
  /** Remove a profile at the version read (schedule:admin; compare-and-set; audited) */
  deleteExportProfile: { method: 'DELETE', path: '/api/v1/export-profiles/{id}', params: ['id'] },
} as const;

export type SchedulingOperation = keyof typeof SchedulingOperations;
