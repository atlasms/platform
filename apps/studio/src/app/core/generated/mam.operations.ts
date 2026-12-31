// GENERATED FROM docs/architecture/openapi/mam.yaml — DO NOT EDIT.
//
// Regenerate with `npm run api:types`. `npm run api:check` fails the build when this file and the
// contract disagree, which is the whole point: MAM's API shape is decided in the contract
// and this file is a projection of it, not a second opinion.

/**
 * Every operation in mam.yaml: method, the path as the gateway serves it, and its path
 * parameters. Studio's `ApiClient` builds each request from one of these entries.
 */
export const MamOperations = {
  /** List/browse assets (scope asset:read, category-scoped) */
  listAssets: { method: 'GET', path: '/api/v1/assets', params: [] },
  /** Create an asset (scope asset:write) */
  createAsset: { method: 'POST', path: '/api/v1/assets', params: [] },
  /** Asset counts per lifecycle state for the channel (scope asset:read, UNSCOPED only) */
  getAssetStateCounts: { method: 'GET', path: '/api/v1/assets/counts', params: [] },
  /** Get an asset (core + extensible metadata) */
  getAsset: { method: 'GET', path: '/api/v1/assets/{id}', params: ['id'] },
  /** Update asset metadata (scope asset:write) */
  updateAsset: { method: 'PATCH', path: '/api/v1/assets/{id}', params: ['id'] },
  /** The asset's version chain, oldest first (scope asset:read) */
  listAssetVersions: { method: 'GET', path: '/api/v1/assets/{id}/versions', params: ['id'] },
  /** Make another asset this one's next version, cloning its metadata (FR-MAM-6, FR-APP-3) */
  createAssetVersion: { method: 'POST', path: '/api/v1/assets/{id}/versions', params: ['id'] },
  /** Start processing - created to processing; emits no event (scope asset:write) */
  startAssetProcessing: { method: 'POST', path: '/api/v1/assets/{id}/process', params: ['id'] },
  /** Mark ready - processing to ready; needs renditions and the mandatory metadata (scope asset:write) */
  markAssetReady: { method: 'POST', path: '/api/v1/assets/{id}/ready', params: ['id'] },
  /** Approve an asset for air - manual verdict (scope asset:approve) */
  approveAsset: { method: 'POST', path: '/api/v1/assets/{id}/approve', params: ['id'] },
  /** Reject an asset - manual verdict (scope asset:approve) */
  rejectAsset: { method: 'POST', path: '/api/v1/assets/{id}/reject', params: ['id'] },
  /** Retained review-verdict history for an asset, newest first (scope asset:read; EP-24.4, FR-APP-5) — every approval and rejection, manual or automatic, with who gave it, when, at which review point and why. Never edited: the store refuses an update or a delete, and the history outlives a purged asset. */
  listVerdicts: { method: 'GET', path: '/api/v1/assets/{id}/verdicts', params: ['id'] },
  /** Simple free-text search (scope asset:read) */
  simpleSearch: { method: 'GET', path: '/api/v1/search', params: [] },
  /** Faceted search over the projected EFFECTIVE values — inherited ones included (scope asset:read, per asset; EP-28.6, FR-TAX-5/6) */
  advancedSearch: { method: 'POST', path: '/api/v1/search', params: [] },
  /** Rebuild the channel's search index from the assets (scope taxonomy:admin) */
  reindexSearch: { method: 'POST', path: '/api/v1/search/reindex', params: [] },
  /** The channel's custom field schemas (scope asset:read) */
  listFieldSchemas: { method: 'GET', path: '/api/v1/field-schemas', params: [] },
  /** Define or replace the custom fields of a media type / category scope (scope metadata:admin — decided 2026-11-06, it was taxonomy:admin; EP-27.4). Without `version` it is a NEW schema (an existing id is a 409); with it, a compare-and-set replacement of that version (another write in between is a 409). Judged whole first: a 422's `details.problems` place every refusal at its path. Audited. */
  putFieldSchema: { method: 'PUT', path: '/api/v1/field-schemas', params: [] },
  /** The asset's extended values with the field definitions that govern them (scope asset:read) */
  getAssetExtended: { method: 'GET', path: '/api/v1/assets/{id}/extended', params: ['id'] },
  /** Merge extended values; each is validated against its field definition (scope asset:write on the fields' groups) */
  updateAssetExtended: { method: 'PATCH', path: '/api/v1/assets/{id}/extended', params: ['id'] },
  /** What the asset inherits from its category chain, live, each value with its origin (scope asset:read; EP-28.2) */
  getAssetInherited: { method: 'GET', path: '/api/v1/assets/{id}/inherited', params: ['id'] },
  /** The asset's files as mirrored from the HSM ledger (scope asset:read / files) */
  listAssetFiles: { method: 'GET', path: '/api/v1/assets/{id}/files', params: ['id'] },
  /** A short-lived URL a browser reads one file through — ADR-0012 (scope asset:read / files) */
  getAssetMediaUrl: {
    method: 'GET',
    path: '/api/v1/assets/{id}/files/{kind}/url',
    params: ['id', 'kind'],
  },
  /** The asset's shot list — time-coded segments, ordered by start (scope asset:read / shotlist) */
  getAssetShotList: { method: 'GET', path: '/api/v1/assets/{id}/shotlist', params: ['id'] },
  /** Replace the asset's shot list, whole (scope asset:write / shotlist) */
  putAssetShotList: { method: 'PUT', path: '/api/v1/assets/{id}/shotlist', params: ['id'] },
  /** Dismiss a derived value held beside a field a person set (scope asset:write on the field's group) */
  dismissAssetDerived: {
    method: 'DELETE',
    path: '/api/v1/assets/{id}/derived/{field}',
    params: ['id', 'field'],
  },
  /** The asset's free-form tags (FR-TAX-1) */
  listAssetTags: { method: 'GET', path: '/api/v1/assets/{id}/tags', params: ['id'] },
  /** Replace the asset's tag set; unknown labels are minted (scope asset:write / taxonomy) */
  setAssetTags: { method: 'PUT', path: '/api/v1/assets/{id}/tags', params: ['id'] },
  /** The channel's tag cloud (scope taxonomy:read) */
  listTags: { method: 'GET', path: '/api/v1/tags', params: [] },
  /** Create a tag (scope taxonomy:admin) */
  createTag: { method: 'POST', path: '/api/v1/tags', params: [] },
  /** The channel's category tree, flat and in path order (scope taxonomy:read). See ../data-model.md §2.6. */
  listCategories: { method: 'GET', path: '/api/v1/categories', params: [] },
  /** Create a category under a parent, or at the root (scope taxonomy:admin over the new path; audited). Its key is fixed for good: the path is built from keys. */
  createCategory: { method: 'POST', path: '/api/v1/categories', params: [] },
  /** One category (scope taxonomy:read) */
  getCategory: { method: 'GET', path: '/api/v1/categories/{id}', params: ['id'] },
  /** Change labels, kind, sort order, description (core), media defaults (defaults) or mediaAddable, deprecation, reviewNeeded, keepDuration, defaultExpiry (policies) over the version read (compare-and-set; taxonomy:admin over its path, in each group touched; audited). Not the key, not the parent: see move. */
  updateCategory: { method: 'PATCH', path: '/api/v1/categories/{id}', params: ['id'] },
  /** What the category inherits from its ancestors — each default and policy it does not set, with its origin (scope taxonomy:read; EP-28.2) */
  getCategoryInherited: {
    method: 'GET',
    path: '/api/v1/categories/{id}/inherited',
    params: ['id'],
  },
  /** Move a category and its subtree under another parent, or to the root, in one transaction (taxonomy:admin over BOTH positions; every node a revision, audited). Grants follow the position: one scoped to the old path stops covering the subtree. */
  moveCategory: { method: 'POST', path: '/api/v1/categories/{id}/move', params: ['id'] },
  /** List subjects (controlled vocabulary) */
  listSubjects: { method: 'GET', path: '/api/v1/subjects', params: [] },
  /** Create a subject */
  createSubject: { method: 'POST', path: '/api/v1/subjects', params: [] },
  /** The channel's people register by name, live unless includeDeprecated (scope people:read; EP-28.5) */
  listPeople: { method: 'GET', path: '/api/v1/people', params: [] },
  /** Add a person — a name and an optional image reference, nothing else (FR-PPL-2; scope people:admin; audited, person.created) */
  createPerson: { method: 'POST', path: '/api/v1/people', params: [] },
  /** One person, deprecated included — a cast entry naming them still resolves (scope people:read) */
  getPerson: { method: 'GET', path: '/api/v1/people/{id}', params: ['id'] },
  /** Rename, change the image reference, deprecate or restore, over the version read (compare-and-set; scope people:admin; audited) */
  updatePerson: { method: 'PATCH', path: '/api/v1/people/{id}', params: ['id'] },
  /** The asset's edit projects, newest first (scope asset:read) — EP-26.3: what the asset editor lists so a timeline is reopened rather than started again. */
  listEditProjects: { method: 'GET', path: '/api/v1/assets/{id}/edit-projects', params: ['id'] },
  /** Start a media-editor project over an asset's renditions (scope asset:write). See ../services/media-editor.md. */
  createEditProject: { method: 'POST', path: '/api/v1/assets/{id}/edit-projects', params: ['id'] },
  /** Get an edit project (timeline) (scope asset:read) */
  getEditProject: { method: 'GET', path: '/api/v1/edit-projects/{id}', params: ['id'] },
  /** Save the timeline (clips, in/out, transitions, filters) (scope asset:write) */
  updateEditProject: { method: 'PATCH', path: '/api/v1/edit-projects/{id}', params: ['id'] },
  /** Flatten the timeline into a rendition - issues editor.render.requested to MTS (scope asset:write, FR-EDT-4) */
  renderEditProject: { method: 'POST', path: '/api/v1/edit-projects/{id}/render', params: ['id'] },
  /** The cached reference snapshot MAM owns (vocabularies + resolved settings) with a configVersion (scope config:read). Supports If-None-Match. See ../configuration-and-reference-data.md §5. */
  getReferenceSnapshot: { method: 'GET', path: '/api/v1/reference', params: [] },
  /** The channel's media types — the built-ins, overridden or not, and its own — by sortOrder then key (config:read or config:admin) */
  getMediaTypeRegistry: { method: 'GET', path: '/api/v1/registries/media-type', params: [] },
  /** Add a media type of the channel's own, of one handler (config:admin; audited) */
  createMediaType: { method: 'POST', path: '/api/v1/registries/media-type', params: [] },
  /** Replace an entry's labels, icon, enabled and sortOrder over its version - a built-in not yet overridden is version 0. Not its key, not its kind (config:admin; audited) */
  replaceMediaType: { method: 'PUT', path: '/api/v1/registries/media-type/{key}', params: ['key'] },
  /** May this person file what they ingest in this category? (signed; read-only — EP-34.2) */
  checkIngestCategory: { method: 'POST', path: '/internal/v1/ingest-category', params: [] },
  /** Every MAM setting — its descriptor, what it resolves to for the caller (their channel, then their own user value) and from which level, the rows behind it at the levels the caller sees, and the levels the caller may write (scope config:read or config:admin in the channel). A sensitive value is never shown, and a writersOnly one only to a caller who may write its level. */
  getMamSettings: { method: 'GET', path: '/api/v1/settings/mam', params: [] },
  /** Set the value at one level (EP-33.2). config:admin scoped to the level — the caller's channel for `channel`, an UNSCOPED grant for `deployment`; a `user` value is the caller's own and needs no permission. Validated from the descriptor (422 with details.problems). Compare-and-set: a first value at a level sends no version, and a row that exists must be named by its version (409 otherwise, with details.version). Commits the row, audit.recorded (entity `setting`) and config.changed in one transaction. */
  putMamSetting: { method: 'PUT', path: '/api/v1/settings/mam/{key}', params: ['key'] },
  /** Reset one level to inherited — the next level up, or the code default. The same permission as a write, compare-and-set on `version`, audited and announced like one. A level with nothing set is already inherited and answers the setting unchanged. */
  resetMamSetting: { method: 'DELETE', path: '/api/v1/settings/mam/{key}', params: ['key'] },
  /** A vocabulary's live terms by sortOrder then key — the deprecated and merged too with includeDeprecated (scope taxonomy:read; EP-28.3) */
  listVocabularyTerms: {
    method: 'GET',
    path: '/api/v1/vocabularies/{vocabulary}',
    params: ['vocabulary'],
  },
  /** Add a term (scope taxonomy:admin in the channel — not a category-scoped grant; audited) */
  createVocabularyTerm: {
    method: 'POST',
    path: '/api/v1/vocabularies/{vocabulary}',
    params: ['vocabulary'],
  },
  /** One term, deprecated or merged included — every reference still resolves (scope taxonomy:read) */
  getVocabularyTerm: {
    method: 'GET',
    path: '/api/v1/vocabularies/{vocabulary}/{termId}',
    params: ['vocabulary', 'termId'],
  },
  /** Rename / reorder / annotate / deprecate or restore a term over the version read (compare-and-set; scope taxonomy:admin; audited). The key never changes; a merged term cannot be restored. Never deletes. */
  updateVocabularyTerm: {
    method: 'PATCH',
    path: '/api/v1/vocabularies/{vocabulary}/{termId}',
    params: ['vocabulary', 'termId'],
  },
  /** Merge this term into another live term of the same vocabulary — it is deprecated with replacedById; ONE audited write, no asset rewritten (scope taxonomy:admin) */
  mergeVocabularyTerm: {
    method: 'POST',
    path: '/api/v1/vocabularies/{vocabulary}/{termId}/merge',
    params: ['vocabulary', 'termId'],
  },
} as const;

export type MamOperation = keyof typeof MamOperations;
