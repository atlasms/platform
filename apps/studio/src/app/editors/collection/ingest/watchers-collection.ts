import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { Watcher } from '../../../core/generated/rim.types.ts';
import { WatchersService } from '../../../core/watchers.service.ts';
import { WatcherEditor } from '../../watcher-editor.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/**
 * Ingest › Watchers (EP-15.2): the channel's folder watchers, each edited in the pane by the
 * watcher editor. `ingest:admin`, the one permission every call here needs.
 */
@Component({
  selector: 'atlas-watchers-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, WatcherEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('ingest.view.watchers')"
      icon="codicon-eye"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="true"
      [createLabel]="locale.t('watchers.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('watchers.new') : (chosen()?.name ?? '')"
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
        [empty]="locale.t('watchers.none')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('watchers.name') }}</span>
            <input name="name" [(ngModel)]="name" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('watchers.path') }}</span>
            <input name="path" [(ngModel)]="path" autocomplete="off" placeholder="playout/drops" />
          </label>
          <p class="muted">{{ locale.t('watchers.pathHint') }}</p>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button class="primary" type="submit" [disabled]="busy() || !name.trim() || !path.trim()">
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
            <atlas-watcher-editor [watcherId]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class WatchersCollection extends CollectionBase<Watcher> {
  private readonly api = inject(WatchersService);
  readonly rowId = (w: Watcher): string => w.id;
  protected readonly chosen = computed(() => this.rows().find((w) => w.id === this.selected()));
  protected name = '';
  protected path = '';

  protected readonly columns: readonly GridColumn<Watcher>[] = [
    { key: 'name', label: this.locale.t('watchers.name'), value: (w) => w.name },
    { key: 'path', label: this.locale.t('watchers.path'), value: (w) => w.path, mono: true },
    {
      key: 'after',
      label: this.locale.t('grid.afterPickup'),
      value: (w) => this.locale.t('watchers.after.' + w.afterPickup),
      width: '10rem',
    },
    {
      key: 'state',
      label: this.locale.t('grid.state'),
      value: (w) => (w.enabled ? '' : this.locale.t('watchers.disabled')),
      tone: (w) => (w.enabled ? null : 'danger'),
      width: '8rem',
    },
  ];

  protected fetch() {
    return this.api.list();
  }

  /**
   * With RIM's defaults — settle 10 s, every file, `delete` after pickup — and chosen, where the
   * rest is set. A path RIM refuses (out of the channel's directory, or a folder another watcher
   * has) is its message, shown here.
   */
  protected create(): void {
    const name = this.name.trim();
    const path = this.path.trim();
    if (!name || !path || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    this.api.create({ name, path }).subscribe({
      next: (watcher) => {
        this.name = '';
        this.path = '';
        this.created(watcher);
      },
      error: (err: { error?: { message?: string } }) =>
        this.createFailed(err.error?.message ?? this.locale.t('admin.createError')),
    });
  }
}
