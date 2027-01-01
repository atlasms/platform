// GENERATED FROM docs/architecture/openapi/newsroom.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: Newsroom's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

/**
 * Every operation in newsroom.yaml: method, the path as the gateway serves it, and its path
 * parameters. Studio's `ApiClient` builds each request from one of these entries.
 */
export const NewsroomOperations = {
  /** The channel's rundowns, the latest slot first (scope news:read) */
  listRundowns: { method: 'GET', path: '/api/v1/rundowns', params: [] },
  /** Create a rundown (scope news:write) */
  createRundown: { method: 'POST', path: '/api/v1/rundowns', params: [] },
  /** One rundown with its stories, in running order, and its timing (scope news:read) */
  getRundown: { method: 'GET', path: '/api/v1/rundowns/{id}', params: ['id'] },
  /** Change the title, the day, the slot or the length (scope news:write) */
  updateRundown: { method: 'PATCH', path: '/api/v1/rundowns/{id}', params: ['id'] },
  /** Delete a draft; its stories stay, in no rundown (scope news:write) */
  deleteRundown: { method: 'DELETE', path: '/api/v1/rundowns/{id}', params: ['id'] },
  /** The running order — every story id, once (scope news:write) */
  orderRundown: { method: 'PATCH', path: '/api/v1/rundowns/{id}/order', params: ['id'] },
  /** Send the rundown to Scheduling (scope news:send) */
  handOffRundown: { method: 'POST', path: '/api/v1/rundowns/{id}/handoff', params: ['id'] },
  /** The channel's stories, newest first (scope news:read) */
  listStories: { method: 'GET', path: '/api/v1/stories', params: [] },
  /** Create a story, at the end of a rundown or in none (scope news:write) */
  createStory: { method: 'POST', path: '/api/v1/stories', params: [] },
  /** One story (scope news:read) */
  getStory: { method: 'GET', path: '/api/v1/stories/{id}', params: ['id'] },
  /** Change a story (scope news:write) */
  updateStory: { method: 'PATCH', path: '/api/v1/stories/{id}', params: ['id'] },
  /** Delete a story that has not aired; it leaves its rundown (scope news:write) */
  deleteStory: { method: 'DELETE', path: '/api/v1/stories/{id}', params: ['id'] },
  /** Move a story along — news:write, and news:approve to pass it to Ready */
  moveStory: { method: 'POST', path: '/api/v1/stories/{id}/status', params: ['id'] },
  /** A story's script — its paragraphs, its timing and who is in it (scope news:read) */
  getScript: { method: 'GET', path: '/api/v1/scripts/{storyId}', params: ['storyId'] },
  /** Add one paragraph (scope news:write) */
  addParagraph: {
    method: 'POST',
    path: '/api/v1/scripts/{storyId}/paragraphs',
    params: ['storyId'],
  },
  /** Change or move one paragraph (scope news:write) */
  updateParagraph: {
    method: 'PATCH',
    path: '/api/v1/scripts/{storyId}/paragraphs/{id}',
    params: ['storyId', 'id'],
  },
  /** Remove one paragraph (scope news:write) */
  removeParagraph: {
    method: 'DELETE',
    path: '/api/v1/scripts/{storyId}/paragraphs/{id}',
    params: ['storyId', 'id'],
  },
  /** "I am here", and in which paragraph; answers who else is (scope news:read) */
  announcePresence: {
    method: 'POST',
    path: '/api/v1/scripts/{storyId}/presence',
    params: ['storyId'],
  },
  /** Every Newsroom setting, resolved for the caller, with the rows behind it (config:read or config:admin) */
  getNewsroomSettings: { method: 'GET', path: '/api/v1/settings/newsroom', params: [] },
  /** Set one level — compare-and-set on version, validated from the descriptor, audited and announced (config.changed) in one transaction (config:admin at that level) */
  putNewsroomSetting: { method: 'PUT', path: '/api/v1/settings/newsroom/{key}', params: ['key'] },
  /** Reset one level to inherited — the same permission and compare-and-set as a write */
  resetNewsroomSetting: {
    method: 'DELETE',
    path: '/api/v1/settings/newsroom/{key}',
    params: ['key'],
  },
  /** Incoming wire items, by when the agency published them, newest first (scope news:read) */
  listWires: { method: 'GET', path: '/api/v1/wires', params: [] },
  /** One wire item, whole (scope news:read) */
  getWire: { method: 'GET', path: '/api/v1/wires/{id}', params: ['id'] },
  /** Make a story from a wire item; a second one from the same item is a 409 with the first's `storyId` (scope news:write) */
  promoteWire: { method: 'POST', path: '/api/v1/wires/{id}/promote', params: ['id'] },
  /** The channel's rundown templates, by name (scope news:read) */
  listRundownTemplates: { method: 'GET', path: '/api/v1/rundown-templates', params: [] },
  /** Define a template; its name is the channel's own (scope config:admin) */
  createRundownTemplate: { method: 'POST', path: '/api/v1/rundown-templates', params: [] },
  /** One template (scope news:read) */
  getRundownTemplate: { method: 'GET', path: '/api/v1/rundown-templates/{id}', params: ['id'] },
  /** Replace a template over the version read; rundowns made from it do not change (scope config:admin) */
  replaceRundownTemplate: { method: 'PUT', path: '/api/v1/rundown-templates/{id}', params: ['id'] },
  /** Remove a template at the version read (scope config:admin) */
  deleteRundownTemplate: {
    method: 'DELETE',
    path: '/api/v1/rundown-templates/{id}',
    params: ['id'],
  },
} as const;

export type NewsroomOperation = keyof typeof NewsroomOperations;
