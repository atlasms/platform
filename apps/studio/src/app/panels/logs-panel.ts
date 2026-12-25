import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { NavTree, type NavNode } from '../workbench/nav-tree.ts';
import { collectionLeaf, openCollection } from './collection-leaf.ts';

type LogsView = 'log' | 'retention';

/** What reveals each view. The panel is revealed by any of these (panels.ts). */
export const LOGS_VIEWS: readonly {
  id: LogsView;
  icon: string;
  permissions: readonly string[];
}[] = [
  // The browse and every history: `logs:read` (logging adds each entry's own read rule).
  { id: 'log', icon: 'codicon-output', permissions: ['logs:read'] },
  // The audit log's own governance (EP-19.4).
  { id: 'retention', icon: 'codicon-archive', permissions: ['compliance:admin'] },
];
export const LOGS_PERMISSIONS: readonly string[] = LOGS_VIEWS.flatMap((v) => v.permissions);

/**
 * The Logs & Analytics panel (studio-frontend.md §2, §6): the channel's audit log — browsed,
 * filtered, each entry opening its entity's history — and the log's retention policy. Reports and
 * metrics are logging's later stories (EP-41); the contract declares them, the service does not
 * serve them yet, so they are not offered here.
 *
 * Since #768 the panel is a navigation tree: the Log leaf opens the browse as a collection tab
 * (`logs/log` — a grid of entries, the chosen one in the pane), Retention opens its form as a page.
 */
@Component({
  selector: 'atlas-logs-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [NavTree],
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.logs') }}</h2>
    <atlas-nav-tree
      [nodes]="tree()"
      [active]="active()"
      [label]="locale.t('workbench.panels.logs')"
      (opened)="open($any($event))"
    />
  `,
  styles: `
    :host {
      display: block;
    }
  `,
})
export class LogsPanel {
  protected readonly locale = inject(LocaleService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  private readonly editors = inject(EditorStore);

  private readonly views = computed(() => {
    this.session.policy();
    return LOGS_VIEWS.filter((v) => this.permissions.canAny(v.permissions));
  });

  protected readonly tree = computed<readonly NavNode[]>(() =>
    this.views().map((v) => ({
      id: v.id,
      label: this.locale.t('logs.view.' + v.id),
      icon: v.icon,
    })),
  );

  protected readonly active = computed(() => collectionLeaf(this.editors, 'logs/'));

  protected open(id: LogsView): void {
    const view = LOGS_VIEWS.find((v) => v.id === id);
    if (view)
      openCollection(this.editors, 'logs/' + id, this.locale.t('logs.view.' + id), view.icon);
  }
}
