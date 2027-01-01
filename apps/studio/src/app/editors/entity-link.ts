import { EDITOR_ICONS } from '../workbench/editor.model.ts';
import type { EditorStore } from '../workbench/editor.store.ts';

/**
 * The editor that opens an audited entity, where its tab is named by the entity's own id. Only what
 * is certain: a `feed` is not here, because its audit does not say whether it is an inbound feed or
 * an outbound one, and those are two editors.
 */
const EDITOR_OF: Readonly<Record<string, string>> = {
  'acceptance-rule-set': 'rules',
  asset: 'asset',
  category: 'category',
  'edit-project': 'edit-project',
  'field-schema': 'field-schema',
  group: 'group',
  recorder: 'recorder',
  'rights-window': 'rights-window',
  role: 'role',
  rundown: 'rundown',
  schedule: 'schedule',
  // A script is kept under its story's id, and is written in the story's tab.
  script: 'story',
  story: 'story',
  user: 'user',
  watcher: 'watcher',
  'web-target': 'web-target',
  workflow: 'workflow',
};

export const hasEditor = (entityType: string): boolean => Object.hasOwn(EDITOR_OF, entityType);

/** Open the entity an audit entry is about, as a tab like any other way in would. */
export function openEntity(
  editors: EditorStore,
  entityType: string,
  entityId: string,
  title: string,
): void {
  const type = EDITOR_OF[entityType];
  if (type === undefined) return;
  const icon = EDITOR_ICONS[type];
  editors.open({ type, resourceId: entityId, title, ...(icon !== undefined ? { icon } : {}) });
}
