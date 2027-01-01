import { ChangeDetectionStrategy, Component, inject, input } from '@angular/core';
import { LocaleService } from '../../core/locale.service.ts';
import { MaintenanceView } from '../../panels/admin/maintenance-view.ts';
import { GroupsCollection } from './admin/groups-collection.ts';
import { RolesCollection } from './admin/roles-collection.ts';
import { UsersCollection } from './admin/users-collection.ts';
import { NotificationTypesCollection } from './admin/notification-types-collection.ts';
import { SettingsCollection } from './admin/settings-collection.ts';
import { StorageCollection } from './admin/storage-collection.ts';
import { VocabulariesCollection } from './admin/vocabularies-collection.ts';
import { PeopleCollection } from './admin/people-collection.ts';
import { RegistriesCollection } from './admin/registries-collection.ts';
import { SchemasCollection } from './admin/schemas-collection.ts';
import { CategoriesCollection } from './admin/categories-collection.ts';
import { ProfilesCollection } from './admin/profiles-collection.ts';
import { ReportPage } from '../../panels/logs/report-view.ts';
import { RetentionView } from '../../panels/logs/retention-view.ts';
import { PreferencesView } from '../../panels/inbox/preferences-view.ts';
import { RightsCollection } from './schedule/rights-collection.ts';
import { ExportProfilesCollection } from './schedule/export-profiles-collection.ts';
import { LogCollection } from './logs/log-collection.ts';
import { QueueCollection } from './ingest/queue-collection.ts';
import { WatchersCollection } from './ingest/watchers-collection.ts';
import { RecordersCollection } from './ingest/recorders-collection.ts';
import { RulesCollection } from './ingest/rules-collection.ts';
import { TasksCollection } from './inbox/tasks-collection.ts';
import { NotificationsCollection } from './inbox/notifications-collection.ts';
import { MessagesCollection } from './inbox/messages-collection.ts';
import { StoriesCollection } from './newsroom/stories-collection.ts';
import { WiresCollection } from './newsroom/wires-collection.ts';
import { RundownTemplatesCollection } from './admin/rundown-templates-collection.ts';

/**
 * A collection tab (#768): the editor-area type `collection`, its resource the view's key —
 * `admin/groups`, `ingest/queue` — as a panel's navigation tree opened it. Each key is its own
 * grid, named by what it holds, so two panels offering one view (Admin and Taxonomy both offer
 * the categories) open one tab. A view that is one form, not a list — Maintenance, the log's
 * Retention, the Inbox's Preferences — shows as a page.
 */
@Component({
  selector: 'atlas-collection-editor',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [
    UsersCollection,
    GroupsCollection,
    RolesCollection,
    NotificationTypesCollection,
    SettingsCollection,
    StorageCollection,
    VocabulariesCollection,
    PeopleCollection,
    RegistriesCollection,
    SchemasCollection,
    CategoriesCollection,
    ProfilesCollection,
    RightsCollection,
    ExportProfilesCollection,
    LogCollection,
    QueueCollection,
    WatchersCollection,
    RecordersCollection,
    RulesCollection,
    TasksCollection,
    NotificationsCollection,
    MessagesCollection,
    StoriesCollection,
    WiresCollection,
    RundownTemplatesCollection,
    MaintenanceView,
    ReportPage,
    RetentionView,
    PreferencesView,
  ],
  template: `
    @switch (key()) {
      @case ('admin/users') {
        <atlas-users-collection [tabId]="tabId()" />
      }
      @case ('admin/groups') {
        <atlas-groups-collection [tabId]="tabId()" />
      }
      @case ('admin/roles') {
        <atlas-roles-collection [tabId]="tabId()" />
      }
      @case ('admin/profiles') {
        <atlas-profiles-collection [tabId]="tabId()" />
      }
      @case ('taxonomy/categories') {
        <atlas-categories-collection [tabId]="tabId()" />
      }
      @case ('admin/schemas') {
        <atlas-schemas-collection [tabId]="tabId()" />
      }
      @case ('admin/registries') {
        <atlas-registries-collection [tabId]="tabId()" />
      }
      @case ('taxonomy/people') {
        <atlas-people-collection [tabId]="tabId()" />
      }
      @case ('taxonomy/vocabularies') {
        <atlas-vocabularies-collection [tabId]="tabId()" />
      }
      @case ('admin/storage') {
        <atlas-storage-collection [tabId]="tabId()" />
      }
      @case ('admin/settings') {
        <atlas-settings-collection [tabId]="tabId()" />
      }
      @case ('admin/notifications') {
        <atlas-notification-types-collection [tabId]="tabId()" />
      }
      @case ('schedule/rights') {
        <atlas-rights-collection [tabId]="tabId()" />
      }
      @case ('schedule/export-profiles') {
        <atlas-export-profiles-collection [tabId]="tabId()" />
      }
      @case ('logs/log') {
        <atlas-log-collection [tabId]="tabId()" />
      }
      @case ('logs/activity') {
        <atlas-report-view name="activity" />
      }
      @case ('logs/ingest-volume') {
        <atlas-report-view name="ingest-volume" />
      }
      @case ('logs/transcode-throughput') {
        <atlas-report-view name="transcode-throughput" />
      }
      @case ('logs/restore-times') {
        <atlas-report-view name="restore-times" />
      }
      @case ('logs/user-activity') {
        <atlas-report-view name="user-activity" />
      }
      @case ('newsroom/stories') {
        <atlas-stories-collection [tabId]="tabId()" />
      }
      @case ('newsroom/mine') {
        <atlas-stories-collection [tabId]="tabId()" [mine]="true" />
      }
      @case ('newsroom/wires') {
        <atlas-wires-collection [tabId]="tabId()" />
      }
      @case ('admin/rundownTemplates') {
        <atlas-rundown-templates-collection [tabId]="tabId()" />
      }
      @case ('ingest/queue') {
        <atlas-queue-collection [tabId]="tabId()" />
      }
      @case ('ingest/watchers') {
        <atlas-watchers-collection [tabId]="tabId()" />
      }
      @case ('ingest/recorders') {
        <atlas-recorders-collection [tabId]="tabId()" />
      }
      @case ('ingest/rules') {
        <atlas-rules-collection [tabId]="tabId()" />
      }
      @case ('inbox/tasks') {
        <atlas-tasks-collection [tabId]="tabId()" />
      }
      @case ('inbox/notifications') {
        <atlas-notifications-collection [tabId]="tabId()" />
      }
      @case ('inbox/messages') {
        <atlas-messages-collection [tabId]="tabId()" />
      }
      @default {
        <div class="page">
          @switch (key()) {
            @case ('admin/maintenance') {
              <atlas-maintenance-view />
            }
            @case ('logs/retention') {
              <atlas-retention-view />
            }
            @case ('inbox/preferences') {
              <atlas-preferences-view />
            }
            @default {
              <p class="muted">{{ locale.t('editor.loadFailed') }}</p>
            }
          }
        </div>
      }
    }
  `,
  styles: `
    :host {
      display: block;
      block-size: 100%;
      min-block-size: 0;
    }
    .page {
      max-inline-size: 48rem;
      padding: var(--spacing-size120) var(--spacing-size200);
    }
  `,
})
export class CollectionEditor {
  protected readonly locale = inject(LocaleService);
  readonly key = input.required<string>();
  readonly tabId = input.required<string>();
}
