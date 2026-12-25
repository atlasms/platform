import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { GroupsService } from '../../../core/groups.service.ts';
import type { Group } from '../../../core/generated/iam.types.ts';
import { GroupEditor } from '../../group-editor.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/** Admin › Users › Groups (EP-10.6): every group, edited in the pane by the group editor. */
@Component({
  selector: 'atlas-groups-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, GroupEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.groups')"
      icon="codicon-organization"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="true"
      [createLabel]="locale.t('admin.newGroup')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('admin.newGroup') : (chosen()?.name ?? '')"
      [(filter)]="filter"
      (create)="startCreate()"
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
        [empty]="locale.t('admin.noGroups')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('admin.name') }}</span>
            <input name="name" [(ngModel)]="name" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('admin.description') }}</span>
            <input name="description" [(ngModel)]="description" autocomplete="off" />
          </label>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button class="primary" type="submit" [disabled]="busy() || !name.trim()">
            {{ locale.t('admin.create') }}
          </button>
        </form>
      } @else if (selected(); as id) {
        <atlas-collection-pane
          detail
          [paneId]="paneIdOf(id)"
          (saved)="load()"
          (closed)="paneClosed()"
          (dirtyChange)="paneDirtyChanged($event)"
        >
          @for (key of [id]; track key) {
            <atlas-group-editor [groupId]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class GroupsCollection extends CollectionBase<Group> {
  private readonly api = inject(GroupsService);
  readonly rowId = (g: Group): string => g.id;
  protected name = '';
  protected description = '';

  protected readonly columns: readonly GridColumn<Group>[] = [
    { key: 'name', label: this.locale.t('admin.name'), value: (g) => g.name },
    {
      key: 'description',
      label: this.locale.t('admin.description'),
      value: (g) => g.description ?? '',
    },
    {
      key: 'scope',
      label: this.locale.t('grid.scope'),
      value: (g) => this.locale.t(g.channelId ? 'admin.scopeChannel' : 'admin.platformWide'),
      width: '10rem',
    },
  ];

  protected chosen(): Group | undefined {
    return this.rows().find((g) => g.id === this.selected());
  }

  protected fetch() {
    return this.api.list();
  }

  protected create(): void {
    const name = this.name.trim();
    if (!name || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    const description = this.description.trim();
    this.api.create({ name, ...(description ? { description } : {}) }).subscribe({
      next: (group) => {
        this.name = '';
        this.description = '';
        this.created(group);
      },
      error: (err: { error?: { message?: string } }) =>
        this.createFailed(err.error?.message ?? this.locale.t('admin.createError')),
    });
  }
}
