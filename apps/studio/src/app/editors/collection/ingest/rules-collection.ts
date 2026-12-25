import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { AcceptanceRuleSet } from '../../../core/generated/rim.types.ts';
import { RecordersService } from '../../../core/recorders.service.ts';
import { RulesService } from '../../../core/rules.service.ts';
import { WatchersService } from '../../../core/watchers.service.ts';
import { RuleSetEditor } from '../../rule-set-editor.ts';
import { describeScope } from '../../rule-set.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/**
 * Ingest › Acceptance rules (EP-15.3 in Studio): the channel's rule sets — what each applies to,
 * how many rules, whether it is on — each edited in the pane by the rule-set editor.
 * `ingest:admin`. A set scoped to one watcher or recorder is named by its NAME.
 */
@Component({
  selector: 'atlas-rules-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, RuleSetEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('ingest.view.rules')"
      icon="codicon-checklist"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="true"
      [createLabel]="locale.t('rules.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('rules.new') : (chosen()?.name ?? '')"
      [(filter)]="filter"
      (create)="startCreate()"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <p filters class="muted">{{ locale.t('rules.why') }}</p>
      <atlas-data-grid
        grid
        [columns]="columns()"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('rules.none')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('rules.name') }}</span>
            <input name="name" [(ngModel)]="name" autocomplete="off" required />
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
            <atlas-rule-set-editor [setId]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
})
export class RulesCollection extends CollectionBase<AcceptanceRuleSet> {
  private readonly api = inject(RulesService);
  private readonly watchersApi = inject(WatchersService);
  private readonly recordersApi = inject(RecordersService);
  readonly rowId = (s: AcceptanceRuleSet): string => s.id;
  protected readonly chosen = computed(() => this.rows().find((s) => s.id === this.selected()));
  protected name = '';
  /** `watch:<id>` / `recorder:<id>` → its name. */
  private readonly names = signal<ReadonlyMap<string, string>>(new Map());

  protected readonly columns = computed<readonly GridColumn<AcceptanceRuleSet>[]>(() => {
    const names = this.names();
    return [
      { key: 'name', label: this.locale.t('rules.name'), value: (s) => s.name },
      {
        key: 'scope',
        label: this.locale.t('grid.appliesTo'),
        value: (s) =>
          describeScope(
            s.scope,
            (k) => this.locale.t(k),
            (kind, id) => names.get(`${kind}:${id}`),
          ),
      },
      {
        key: 'rules',
        label: this.locale.t('grid.rules'),
        value: (s) => String(s.rules.length),
        align: 'end',
        width: '6rem',
      },
      {
        key: 'state',
        label: this.locale.t('grid.state'),
        value: (s) => (s.enabled ? '' : this.locale.t('rules.disabled')),
        tone: (s) => (s.enabled ? null : 'danger'),
        width: '8rem',
      },
    ];
  });

  override ngOnInit(): void {
    super.ngOnInit();
    this.watchersApi.list().subscribe({
      next: (list) => this.addNames(list.map((w) => [`watch:${w.id}`, w.name] as const)),
      error: () => undefined,
    });
    this.recordersApi.list().subscribe({
      next: (list) => this.addNames(list.map((r) => [`recorder:${r.id}`, r.name] as const)),
      error: () => undefined,
    });
  }

  private addNames(entries: readonly (readonly [string, string])[]): void {
    this.names.update((m) => new Map([...m, ...entries]));
  }

  protected fetch() {
    return this.api.list();
  }

  /** An empty set applying to every job — it holds nothing until it has rules — then chosen. */
  protected create(): void {
    const name = this.name.trim();
    if (!name || this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    this.api.create({ name, scope: {}, rules: [], enabled: true }).subscribe({
      next: (set) => {
        this.name = '';
        this.created(set);
      },
      error: (err: { error?: { message?: string } }) =>
        this.createFailed(err.error?.message ?? this.locale.t('admin.createError')),
    });
  }
}
