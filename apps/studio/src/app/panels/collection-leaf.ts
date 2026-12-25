import type { EditorStore } from '../workbench/editor.store.ts';

/**
 * A panel's navigation tree and its collection tabs (#768): a leaf opens `collection:<key>`, and
 * the leaf of the focused tab is the tree's selected row. Keys are named by what they hold —
 * `taxonomy/categories`, `ingest/queue` — so two panels that offer one view open one tab.
 */
export function openCollection(
  editors: EditorStore,
  key: string,
  title: string,
  icon: string,
): void {
  editors.open({ type: 'collection', resourceId: key, title, icon });
}

/** The focused tab's key after `prefix`, when it is a collection under it; else null. */
export function collectionLeaf(editors: EditorStore, prefix: string): string | null {
  const tab = editors.activeTab();
  return tab?.type === 'collection' && tab.resourceId.startsWith(prefix)
    ? tab.resourceId.slice(prefix.length)
    : null;
}
