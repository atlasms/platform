import { ChangeDetectionStrategy, Component, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { RolesService } from '../../../core/roles.service.ts';
import type { Role } from '../../../core/generated/iam.types.ts';
import { RoleEditor } from '../../role-editor.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/**
 * Admin › Users › Roles (EP-10.4): the channel's roles and the platform's starter roles, edited in
 * the pane by the role editor (a starter role is not this channel's to edit — IAM answers 403).
 */
@Component({
  selector: 'atlas-roles-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, RoleEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.roles')"
      icon="codicon-shield"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="true"
      [createLabel]="locale.t('admin.newRole')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('admin.newRole') : (chosen()?.name ?? chosen()?.id ?? '')"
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
        [empty]="locale.t('admin.none')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('admin.roleId') }}</span>
            <input name="id" [(ngModel)]="id" autocomplete="off" placeholder="news-editor" />
          </label>
          <label>
            <span>{{ locale.t('admin.name') }}</span>
            <input name="name" [(ngModel)]="name" autocomplete="off" required />
          </label>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button class="primary" type="submit" [disabled]="busy() || !name.trim() || !idOk()">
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
            <atlas-role-editor [roleId]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class RolesCollection extends CollectionBase<Role> {
  private readonly api = inject(RolesService);
  readonly rowId = (r: Role): string => r.id;
  protected id = '';
  protected name = '';

  protected readonly columns: readonly GridColumn<Role>[] = [
    { key: 'name', label: this.locale.t('admin.name'), value: (r) => r.name ?? r.id },
    { key: 'id', label: this.locale.t('grid.id'), value: (r) => r.id, mono: true },
    {
      key: 'rules',
      label: this.locale.t('grid.rules'),
      value: (r) => String(r.rules.length),
      width: '6rem',
      align: 'end',
    },
    {
      key: 'scope',
      label: this.locale.t('grid.scope'),
      value: (r) => this.locale.t(r.channelId ? 'admin.scopeChannel' : 'admin.platformWide'),
      width: '10rem',
    },
  ];

  protected chosen(): Role | undefined {
    return this.rows().find((r) => r.id === this.selected());
  }

  protected fetch() {
    return this.api.list();
  }

  /** Kebab-case, or nothing — IAM mints one when it is omitted. */
  protected idOk(): boolean {
    return this.id === '' || /^[a-z][a-z0-9-]*$/.test(this.id);
  }

  protected create(): void {
    const name = this.name.trim();
    if (!name || !this.idOk() || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    this.api.create({ name, rules: [], ...(this.id ? { id: this.id } : {}) }).subscribe({
      next: (role) => {
        this.id = '';
        this.name = '';
        this.created(role);
      },
      error: (err: { status?: number; error?: { message?: string } }) =>
        this.createFailed(
          err.status === 409
            ? this.locale.t('admin.roleIdTaken')
            : (err.error?.message ?? this.locale.t('admin.createError')),
        ),
    });
  }
}
