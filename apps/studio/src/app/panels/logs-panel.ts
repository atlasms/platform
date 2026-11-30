import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { LogView } from './logs/log-view.ts';
import { RetentionView } from './logs/retention-view.ts';

type LogsView = 'log' | 'retention';

/** What reveals each view. The panel is revealed by any of these (panels.ts). */
export const LOGS_VIEWS: readonly { id: LogsView; permissions: readonly string[] }[] = [
  // The browse and every history: `logs:read` (logging adds each entry's own read rule).
  { id: 'log', permissions: ['logs:read'] },
  // The audit log's own governance (EP-19.4).
  { id: 'retention', permissions: ['compliance:admin'] },
];
export const LOGS_PERMISSIONS: readonly string[] = LOGS_VIEWS.flatMap((v) => v.permissions);

/**
 * The Logs & Analytics panel (studio-frontend.md §2, §6): the channel's audit log — browsed,
 * filtered, each entry opening its entity's history — and the log's retention policy. Reports and
 * metrics are logging's later stories (EP-41); the contract declares them, the service does not
 * serve them yet, so they are not offered here.
 */
@Component({
  selector: 'atlas-logs-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [LogView, RetentionView],
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.logs') }}</h2>
    <nav class="views" role="tablist" [attr.aria-label]="locale.t('workbench.panels.logs')">
      @for (v of views(); track v) {
        <button
          type="button"
          role="tab"
          [attr.aria-selected]="current() === v"
          [class.active]="current() === v"
          (click)="view.set(v)"
        >
          {{ locale.t('logs.view.' + v) }}
        </button>
      }
    </nav>
    @switch (current()) {
      @case ('log') {
        <atlas-log-view />
      }
      @case ('retention') {
        <atlas-retention-view />
      }
    }
  `,
  styles: `
    :host {
      display: block;
      padding: var(--space-3);
    }
    .panel-title {
      margin: 0 0 var(--space-2);
      font-size: 0.75rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--color-fg-muted);
    }
    .views {
      display: flex;
      gap: var(--space-1);
      margin-block-end: var(--space-2);
      border-block-end: 1px solid var(--color-border);
    }
    .views button {
      padding: var(--space-1) var(--space-2);
      color: var(--color-fg-muted);
      background: none;
      border: none;
      border-block-end: 2px solid transparent;
      cursor: pointer;
      font: inherit;
      font-size: 0.8125rem;
    }
    .views button.active {
      color: var(--color-fg);
      border-block-end-color: var(--color-accent);
    }
    .views button:focus-visible {
      outline: 2px solid var(--color-focus);
      outline-offset: -2px;
    }
  `,
})
export class LogsPanel {
  protected readonly locale = inject(LocaleService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);

  protected readonly views = computed<readonly LogsView[]>(() => {
    this.session.policy();
    return LOGS_VIEWS.filter((v) => this.permissions.canAny(v.permissions)).map((v) => v.id);
  });
  protected readonly view = signal<LogsView | null>(null);
  protected readonly current = computed<LogsView | undefined>(() => {
    const chosen = this.view();
    const views = this.views();
    return chosen !== null && views.includes(chosen) ? chosen : views[0];
  });
}
