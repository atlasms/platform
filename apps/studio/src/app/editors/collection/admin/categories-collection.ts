import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { CategoriesService } from '../../../core/categories.service.ts';
import { categoryLabel } from '../../../core/category-tree.ts';
import type { Category } from '../../../core/generated/mam.types.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import { CategoryEditor } from '../../category-editor.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/** A category key: lowercase, digits and hyphens (MAM's rule, data-model.md §2.6). */
const KEY = /^[a-z0-9][a-z0-9-]*$/;

/**
 * Admin › Catalogue › Categories (#260): the whole tree as a grid, in path order, edited in the
 * pane by the category editor. A deprecated category shows only when asked for.
 */
@Component({
  selector: 'atlas-categories-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, CategoryEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.categories')"
      icon="codicon-list-tree"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="canWrite()"
      [createLabel]="locale.t('categories.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('categories.new') : paneName()"
      [(filter)]="filter"
      (create)="startCreate()"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <label tools class="check">
        <input
          type="checkbox"
          [ngModel]="showDeprecated()"
          (ngModelChange)="showDeprecated.set($event); load()"
        />
        <span>{{ locale.t('categories.showDeprecated') }}</span>
      </label>
      <atlas-data-grid
        grid
        [columns]="columns"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('categories.none')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('categories.parent') }}</span>
            <select name="parent" [(ngModel)]="parentId">
              <option value="">{{ locale.t('categories.root') }}</option>
              @for (c of live(); track c.id) {
                <option [value]="c.id">{{ c.path }}</option>
              }
            </select>
          </label>
          <label>
            <span>{{ locale.t('categories.key') }}</span>
            <input name="key" [(ngModel)]="key" autocomplete="off" placeholder="football" />
          </label>
          <p class="muted">{{ locale.t('categories.keyHint') }}</p>
          <label>
            <span>{{ locale.t('categories.labelEn') }}</span>
            <input name="en" [(ngModel)]="en" autocomplete="off" />
          </label>
          <label>
            <span>{{ locale.t('categories.labelAr') }}</span>
            <input name="ar" lang="ar" dir="rtl" [(ngModel)]="ar" autocomplete="off" />
          </label>
          <label>
            <span>{{ locale.t('categories.labelFa') }}</span>
            <input name="fa" lang="fa" dir="rtl" [(ngModel)]="fa" autocomplete="off" />
          </label>
          <label class="check">
            <input type="checkbox" name="mediaAddable" [(ngModel)]="mediaAddable" />
            <span>{{ locale.t('categories.mediaAddable') }}</span>
          </label>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button
            class="primary"
            type="submit"
            [disabled]="busy() || !keyOk() || !(en.trim() || ar.trim() || fa.trim())"
          >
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
            <atlas-category-editor [categoryId]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class CategoriesCollection extends CollectionBase<Category> {
  private readonly api = inject(CategoriesService);
  private readonly permissions = inject(PermissionService);
  readonly rowId = (c: Category): string => c.id;

  protected readonly showDeprecated = signal(false);
  protected readonly live = computed(() => this.rows().filter((c) => !c.deprecatedAt));
  /** UX only — MAM enforces `taxonomy:admin` over the new node's path. */
  protected readonly canWrite = computed(() => this.permissions.can('taxonomy:admin'));
  protected parentId = '';
  protected key = '';
  protected en = '';
  protected ar = '';
  protected fa = '';
  protected mediaAddable = true;

  protected readonly columns: readonly GridColumn<Category>[] = [
    {
      key: 'label',
      label: this.locale.t('grid.label'),
      // The depth as an indent, so the grid still reads as the tree it is.
      value: (c) => '\u2003'.repeat(Math.max(0, c.depth - 1)) + this.label(c),
    },
    { key: 'path', label: this.locale.t('grid.path'), value: (c) => c.path, mono: true },
    { key: 'kind', label: this.locale.t('grid.kind'), value: (c) => c.kind ?? '', width: '9rem' },
    {
      key: 'state',
      label: this.locale.t('grid.state'),
      value: (c) =>
        c.deprecatedAt
          ? this.locale.t('categories.deprecated')
          : c.mediaAddable
            ? ''
            : this.locale.t('categories.noMedia'),
      tone: (c) => (c.deprecatedAt ? 'danger' : null),
      width: '11rem',
    },
  ];

  protected label(c: Category): string {
    return categoryLabel(c, this.locale.locale());
  }

  protected paneName(): string {
    const c = this.rows().find((r) => r.id === this.selected());
    return c ? this.label(c) : '';
  }

  protected fetch() {
    return this.api.list(this.showDeprecated());
  }

  protected keyOk(): boolean {
    return KEY.test(this.key) && this.key.length <= 64;
  }

  protected create(): void {
    if (this.busy() || !this.keyOk()) return;
    const labels: Record<string, string> = {};
    if (this.en.trim()) labels['en'] = this.en.trim();
    if (this.ar.trim()) labels['ar'] = this.ar.trim();
    if (this.fa.trim()) labels['fa'] = this.fa.trim();
    this.busy.set(true);
    this.createError.set(null);
    this.api
      .create({
        key: this.key,
        labels,
        mediaAddable: this.mediaAddable,
        ...(this.parentId ? { parentId: this.parentId } : {}),
      })
      .subscribe({
        next: (created) => {
          this.key = '';
          this.en = '';
          this.ar = '';
          this.fa = '';
          this.created(created);
          this.load();
        },
        error: (err: { error?: { message?: string } }) =>
          this.createFailed(err.error?.message ?? this.locale.t('admin.writeError')),
      });
  }
}
