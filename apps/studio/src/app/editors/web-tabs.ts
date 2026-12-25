import type { WebTarget } from '../core/generated/integration.types.ts';
import type { EditorStore } from '../workbench/editor.store.ts';

// Opening the web connector's tabs (EP-37.10), kept apart from the editors themselves: the feeds
// panel imports these, and importing them from the editor files would pull both editors into the
// panel's eagerly loaded code instead of the tab's deferred block.

/** Open a site as an editor tab. */
export function openWebTarget(editors: EditorStore, site: Pick<WebTarget, 'id' | 'name'>): void {
  editors.open({
    type: 'web-target',
    resourceId: site.id,
    title: site.name,
    icon: 'codicon-globe',
  });
}

/** Open the channel's web publications as one tab. */
export function openWebPublications(editors: EditorStore, title: string): void {
  editors.open({
    type: 'web-publications',
    resourceId: 'all',
    title,
    icon: 'codicon-link-external',
  });
}
