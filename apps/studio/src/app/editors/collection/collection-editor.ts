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

/**
 * A collection tab (#768): the editor-area type `collection`, its resource the view's key —
 * `admin/groups` — as a panel's navigation tree opened it. Each key is its own grid. Maintenance
 * is not a collection — a page of operator actions — and shows as that page.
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
    MaintenanceView,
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
      @case ('admin/categories') {
        <atlas-categories-collection [tabId]="tabId()" />
      }
      @case ('admin/schemas') {
        <atlas-schemas-collection [tabId]="tabId()" />
      }
      @case ('admin/registries') {
        <atlas-registries-collection [tabId]="tabId()" />
      }
      @case ('admin/people') {
        <atlas-people-collection [tabId]="tabId()" />
      }
      @case ('admin/vocabularies') {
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
      @default {
        <div class="page">
          @switch (key()) {
            @case ('admin/maintenance') {
              <atlas-maintenance-view />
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
