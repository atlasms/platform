import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import type { NotificationType } from '../../../core/generated/notifications.types.ts';
import { NotificationTypesService } from '../../../core/notification-types.service.ts';
import { NotificationTypesView } from '../../../panels/admin/notification-types-view.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/**
 * Admin › Configuration › Notification types (EP-25.5): the channel's registry — each type's
 * severity, whether it is on, on by default or mandatory, and its titles. The pane is the
 * type's form (the same view the side bar used, given one type).
 */
@Component({
  selector: 'atlas-notification-types-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CollectionLayout, DataGrid, NotificationTypesView],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.notifications')"
      icon="codicon-bell"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [paneOpen]="paneOpen()"
      [paneTitle]="paneName()"
      [(filter)]="filter"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <atlas-data-grid
        grid
        [columns]="columns"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('admin.none')"
        (chosen)="choose($event)"
      />
      @if (selected(); as key) {
        <div detail class="pane-view">
          <atlas-notification-types-view [only]="key" (changed)="load()" />
        </div>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
  styles: `
    .pane-view {
      padding: var(--spacing-size120);
    }
  `,
})
export class NotificationTypesCollection extends CollectionBase<NotificationType> {
  private readonly api = inject(NotificationTypesService);
  readonly rowId = (t: NotificationType): string => t.key;

  protected readonly columns: readonly GridColumn<NotificationType>[] = [
    {
      key: 'title',
      label: this.locale.t('grid.label'),
      value: (t) => this.typeName(t.key),
    },
    { key: 'key', label: this.locale.t('grid.key'), value: (t) => t.key, mono: true },
    {
      key: 'severity',
      label: this.locale.t('notificationTypes.severityLabel'),
      value: (t) => this.locale.t('notificationTypes.severity.' + t.severity),
      tone: (t) =>
        t.severity === 'critical' ? 'danger' : t.severity === 'warning' ? 'warning' : null,
      width: '8rem',
    },
    {
      key: 'state',
      label: this.locale.t('grid.state'),
      value: (t) =>
        [
          t.enabled ? '' : this.locale.t('grid.off'),
          t.mandatory ? this.locale.t('grid.mandatory') : '',
          t.origin === 'channel' ? this.locale.t('notificationTypes.overridden') : '',
        ]
          .filter(Boolean)
          .join(' · '),
      tone: (t) => (t.enabled ? null : 'danger'),
      width: '14rem',
    },
  ];

  protected paneName(): string {
    const key = this.selected();
    return key ? this.typeName(key) : '';
  }

  /** A type's name in the interface's language — its key when Studio has no name for it yet. */
  private typeName(key: string): string {
    const name = this.locale.t('inboxPanel.type.' + key);
    return name === 'inboxPanel.type.' + key ? key : name;
  }

  protected fetch() {
    return this.api.list();
  }
}
