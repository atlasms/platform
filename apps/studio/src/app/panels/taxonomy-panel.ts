import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { NavTree, type NavNode } from '../workbench/nav-tree.ts';
import { collectionLeaf, openCollection } from './collection-leaf.ts';

type TaxonomyView = 'categories' | 'vocabularies' | 'people';

/** What reveals each view. The panel is revealed by any of these (panels.ts). */
export const TAXONOMY_VIEWS: readonly {
  id: TaxonomyView;
  icon: string;
  permissions: readonly string[];
}[] = [
  { id: 'categories', icon: 'codicon-list-tree', permissions: ['taxonomy:read'] },
  { id: 'vocabularies', icon: 'codicon-tag', permissions: ['taxonomy:read'] },
  { id: 'people', icon: 'codicon-account', permissions: ['people:read'] },
];
export const TAXONOMY_PERMISSIONS: readonly string[] = ['taxonomy:read', 'people:read'];

/**
 * The People & Taxonomy panel (studio-frontend.md §2): the channel's classification READ by
 * anyone who works with it — the category tree with what each category sets for its media and its
 * policies, the controlled vocabularies, and the people register.
 *
 * Since #768 the panel is a navigation tree whose leaves open the SAME collection tabs as Admin's
 * Catalogue group (`taxonomy/categories`, …): one tab per thing, whichever panel opened it. Those
 * tabs offer editing only to `taxonomy:admin` / `people:admin`, so here, for the many who classify
 * media and need to see what the terms are, they are read-only.
 */
@Component({
  selector: 'atlas-taxonomy-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NavTree],
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.taxonomy') }}</h2>
    <atlas-nav-tree
      [nodes]="tree()"
      [active]="active()"
      [label]="locale.t('workbench.panels.taxonomy')"
      (opened)="open($any($event))"
    />
  `,
  styles: `
    :host {
      display: block;
    }
  `,
})
export class TaxonomyPanel {
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly editors = inject(EditorStore);
  protected readonly locale = inject(LocaleService);

  private readonly views = computed(() => {
    this.session.policy();
    return TAXONOMY_VIEWS.filter((v) => this.permissions.canAny(v.permissions));
  });

  protected readonly tree = computed<readonly NavNode[]>(() =>
    this.views().map((v) => ({
      id: v.id,
      label: this.locale.t('taxonomyPanel.view.' + v.id),
      icon: v.icon,
    })),
  );

  protected readonly active = computed(() => collectionLeaf(this.editors, 'taxonomy/'));

  protected open(id: TaxonomyView): void {
    const view = TAXONOMY_VIEWS.find((v) => v.id === id);
    if (view)
      openCollection(this.editors, 'taxonomy/' + id, this.locale.t('admin.' + id), view.icon);
  }
}
