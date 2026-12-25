import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { catchError, combineLatest, map, of, take, type Observable } from 'rxjs';
import { PermissionService } from '../../../core/permission.service.ts';
import {
  RegistriesService,
  type Registry,
  type RegistryClient,
  type RegistryEntry,
} from '../../../core/registries.service.ts';
import { entryLabel, kindLabel, RegistryEntryEditor } from '../../registry-entry-editor.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/** One row: an entry and the registry it belongs to. */
interface EntryRow {
  readonly client: RegistryClient;
  readonly registry: Registry;
  readonly entry: RegistryEntry;
}

/**
 * Admin › Configuration › Registries (EP-33.4): every Tier-1 registry Studio administers, its
 * entries in one grid, each edited in the pane by the registry-entry editor.
 */
@Component({
  selector: 'atlas-registries-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, RegistryEntryEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.registries')"
      icon="codicon-list-unordered"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="canAdmin()"
      [createLabel]="locale.t('registries.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('registries.new') : paneName()"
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
          @if (clients.length > 1) {
            <label>
              <span>{{ locale.t('grid.registry') }}</span>
              <select name="registry" [(ngModel)]="registryName">
                @for (c of clients; track c.name) {
                  <option [value]="c.name">{{ locale.t(c.titleKey) }}</option>
                }
              </select>
            </label>
          }
          <label>
            <span>{{ locale.t('registries.key') }}</span>
            <input name="key" dir="ltr" [(ngModel)]="key" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('registries.kind') }}</span>
            <select name="kind" [(ngModel)]="kind" required>
              @for (k of kindsOf(registryName); track k) {
                <option [value]="k">{{ kindName(registryName, k) }}</option>
              }
            </select>
          </label>
          <label>
            <span>{{ locale.t('registries.label') }}</span>
            <input name="label" [(ngModel)]="label" autocomplete="off" required />
          </label>
          <p class="muted">{{ locale.t('registries.keyHint') }}</p>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button
            class="primary"
            type="submit"
            [disabled]="busy() || !key.trim() || !kind || !label.trim()"
          >
            {{ locale.t('admin.create') }}
          </button>
        </form>
      } @else if (selected(); as ref) {
        <atlas-collection-pane
          detail
          [paneId]="paneIdOf(ref)"
          (saved)="load()"
          (closed)="paneClosed()"
          (dirtyChange)="paneDirtyChanged($event)"
        >
          @for (key of [ref]; track key) {
            <atlas-registry-entry-editor [entryRef]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class RegistriesCollection extends CollectionBase<EntryRow> {
  private readonly api = inject(RegistriesService);
  private readonly permissions = inject(PermissionService);
  /** The registry-entry editor's own reference: `<registry>/<key>`. */
  readonly rowId = (r: EntryRow): string => `${r.client.name}/${r.entry.key}`;

  protected readonly clients = this.api.registries;
  protected readonly canAdmin = computed(() => this.permissions.can('config:admin'));
  protected registryName = this.api.registries[0]?.name ?? '';
  protected key = '';
  protected kind = '';
  protected label = '';

  protected readonly columns: readonly GridColumn<EntryRow>[] = [
    {
      key: 'label',
      label: this.locale.t('grid.label'),
      value: (r) => `${r.entry.icon ?? ''} ${entryLabel(r.entry, this.locale.locale())}`.trim(),
    },
    { key: 'key', label: this.locale.t('registries.key'), value: (r) => r.entry.key, mono: true },
    {
      key: 'kind',
      label: this.locale.t('registries.kind'),
      value: (r) => this.kindName(r.client.name, r.entry.kind),
      width: '10rem',
    },
    {
      key: 'registry',
      label: this.locale.t('grid.registry'),
      value: (r) => this.locale.t(r.client.titleKey),
      width: '10rem',
    },
    {
      key: 'state',
      label: this.locale.t('grid.state'),
      value: (r) =>
        !r.entry.enabled
          ? this.locale.t('registries.disabled')
          : r.entry.builtIn
            ? this.locale.t('registries.builtIn')
            : '',
      tone: (r) => (r.entry.enabled ? null : 'danger'),
      width: '9rem',
    },
  ];

  protected kindName(registry: string, kind: string): string {
    return kindLabel(this.locale, registry, kind);
  }

  protected kindsOf(registry: string): readonly string[] {
    return this.rows().find((r) => r.client.name === registry)?.registry.kinds ?? [];
  }

  protected paneName(): string {
    const r = this.rows().find((row) => this.rowId(row) === this.selected());
    return r ? entryLabel(r.entry, this.locale.locale()) : '';
  }

  /** Every registry at once; one that fails to read is left out, not the whole grid. */
  protected fetch(): Observable<readonly EntryRow[]> {
    // Once every source has answered — a read that never completes still fills the grid.
    return combineLatest(
      this.api.registries.map((client) =>
        client.list().pipe(
          map((registry) => registry.entries.map((entry) => ({ client, registry, entry }))),
          catchError(() => of([] as EntryRow[])),
        ),
      ),
    ).pipe(
      take(1),
      map((lists) => lists.flat()),
    );
  }

  /**
   * A new entry, labelled in the interface's language and enabled; the rest — other languages, an
   * icon, the order — is set in the pane it opens in.
   */
  protected create(): void {
    const client = this.api.client(this.registryName);
    const key = this.key.trim();
    const label = this.label.trim();
    if (!client || !key || !this.kind || !label || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    const language = this.locale.locale().split('-')[0] ?? 'en';
    client
      .create({ key, kind: this.kind as Registry['kinds'][number], labels: { [language]: label } })
      .subscribe({
        next: (entry) => {
          this.key = '';
          this.label = '';
          const registry = this.rows().find((r) => r.client === client)?.registry;
          if (registry) this.created({ client, registry, entry });
          this.load();
        },
        error: (err: { error?: { message?: string } }) =>
          this.createFailed(err.error?.message ?? this.locale.t('admin.createError')),
      });
  }
}
