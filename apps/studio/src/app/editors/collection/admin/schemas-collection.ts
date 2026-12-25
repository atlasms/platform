import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CategoriesService } from '../../../core/categories.service.ts';
import { FieldSchemasService } from '../../../core/field-schemas.service.ts';
import type { Category, FieldSchema } from '../../../core/generated/mam.types.ts';
import { MediaTypesStore } from '../../../core/media-types.store.ts';
import { ulid } from '../../../core/ulid.ts';
import { FieldSchemaEditor } from '../../field-schema-editor.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/**
 * Admin › Catalogue › Field schemas (EP-27.4): what extended fields each media type — or a branch
 * of the tree — carries, edited in the pane by the field-schema editor.
 */
@Component({
  selector: 'atlas-schemas-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, FieldSchemaEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.schemas')"
      icon="codicon-symbol-structure"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="true"
      [createLabel]="locale.t('admin.newSchema')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('admin.newSchema') : paneName()"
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
        [empty]="locale.t('admin.noSchemas')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('admin.mediaType') }}</span>
            <input name="mediaType" [(ngModel)]="mediaType" list="schema-media-types" required />
            <datalist id="schema-media-types">
              @for (m of mediaTypes; track m) {
                <option [value]="m"></option>
              }
            </datalist>
          </label>
          <label>
            <span>{{ locale.t('admin.appliesTo') }}</span>
            <select name="categoryPath" [(ngModel)]="categoryPath">
              <option value="">{{ locale.t('admin.wholeChannel') }}</option>
              @for (c of categories(); track c.id) {
                <option [value]="c.path">{{ c.path }}</option>
              }
            </select>
          </label>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button class="primary" type="submit" [disabled]="busy() || !mediaType.trim()">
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
            <atlas-field-schema-editor [schemaId]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class SchemasCollection extends CollectionBase<FieldSchema> {
  private readonly api = inject(FieldSchemasService);
  private readonly categoriesApi = inject(CategoriesService);
  private readonly mediaTypeStore = inject(MediaTypesStore);
  readonly rowId = (s: FieldSchema): string => s.id ?? '';

  protected readonly categories = signal<Category[]>([]);
  protected mediaType = 'video';
  protected categoryPath = '';

  protected get mediaTypes(): readonly string[] {
    return this.mediaTypeStore.keys();
  }

  protected readonly columns: readonly GridColumn<FieldSchema>[] = [
    { key: 'mediaType', label: this.locale.t('admin.mediaType'), value: (s) => s.mediaType },
    {
      key: 'appliesTo',
      label: this.locale.t('admin.appliesTo'),
      value: (s) => s.categoryPath ?? this.locale.t('admin.wholeChannel'),
    },
    {
      key: 'fields',
      label: this.locale.t('grid.fields'),
      value: (s) => String(s.fields.length),
      width: '6rem',
      align: 'end',
    },
  ];

  constructor() {
    super();
    this.mediaTypeStore.ensure();
    this.categoriesApi.list().subscribe({
      next: (all) => this.categories.set(all),
      error: () => undefined, // no tree: a schema can still apply to the whole channel
    });
  }

  protected paneName(): string {
    const s = this.rows().find((r) => r.id === this.selected());
    return s ? `${s.mediaType} · ${s.categoryPath ?? this.locale.t('admin.wholeChannel')}` : '';
  }

  protected fetch() {
    return this.api.list();
  }

  /** A new schema with no fields yet: its fields are edited in the pane it opens in. */
  protected create(): void {
    const mediaType = this.mediaType.trim();
    if (!mediaType || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    this.api
      .put({
        id: ulid(),
        mediaType,
        ...(this.categoryPath ? { categoryPath: this.categoryPath } : {}),
        fields: [],
      })
      .subscribe({
        next: (schema) => this.created(schema),
        error: (err: { error?: { detail?: string; message?: string } }) =>
          this.createFailed(
            err.error?.detail ?? err.error?.message ?? this.locale.t('admin.createError'),
          ),
      });
  }
}
