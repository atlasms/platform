import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { NavTree, type NavNode } from '../workbench/nav-tree.ts';
import { collectionLeaf, openCollection } from './collection-leaf.ts';
import { REPORT_VIEWS, type ReportView } from './logs/report.model.ts';

interface LogsView {
  readonly id: string;
  readonly icon: string;
  readonly permissions: readonly string[];
}

const viewOf = (r: ReportView): LogsView => ({ ...r, permissions: [r.permission] });

/** What reveals each view. The panel is revealed by any of these (LOGS_PERMISSIONS, panels.ts). */
export const LOGS_VIEWS: readonly LogsView[] = [
  // The browse and every history: `logs:read` (logging adds each entry's own read rule).
  { id: 'log', icon: 'codicon-output', permissions: ['logs:read'] },
  // The channel's activity as counts (EP-41.3), then its reports (EP-41.1), in a group of their own.
  ...REPORT_VIEWS.map(viewOf),
  // The audit log's own governance (EP-19.4).
  { id: 'retention', icon: 'codicon-archive', permissions: ['compliance:admin'] },
];
const REPORTS: ReadonlySet<string> = new Set(
  REPORT_VIEWS.filter((r) => r.permission === 'analytics:read').map((r) => r.id),
);

/**
 * The Logs & Analytics panel (studio-frontend.md §2, §6): the channel's audit log — browsed,
 * filtered, each entry opening its entity's history —, what it adds up to (the channel's activity
 * and the reports, EP-41.4), and the log's retention policy.
 *
 * Since #768 the panel is a navigation tree: the Log leaf opens the browse as a collection tab
 * (`logs/log` — a grid of entries, the chosen one in the pane); a report and Retention open as pages.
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
      (opened)="open($event)"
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

  protected readonly tree = computed<readonly NavNode[]>(() => {
    const leaf = (v: LogsView): NavNode => ({
      id: v.id,
      label: this.locale.t('logs.view.' + v.id),
      icon: v.icon,
    });
    const reports = this.views().filter((v) => REPORTS.has(v.id));
    return this.views().flatMap((v) => {
      if (!REPORTS.has(v.id)) return [leaf(v)];
      // The group, where its first report is.
      if (v !== reports[0]) return [];
      const label = this.locale.t('logs.view.reports');
      return [{ id: 'reports', label, children: reports.map(leaf) }];
    });
  });

  protected readonly active = computed(() => collectionLeaf(this.editors, 'logs/'));

  protected open(id: string): void {
    const view = LOGS_VIEWS.find((v) => v.id === id);
    if (view)
      openCollection(this.editors, 'logs/' + id, this.locale.t('logs.view.' + id), view.icon);
  }
}
