import { ChangeDetectionStrategy, Component, computed, inject } from '@angular/core';
import { FormsModule } from '@angular/forms';
import type { RightsWindow } from '../../../core/generated/scheduling.types.ts';
import { PermissionService } from '../../../core/permission.service.ts';
import { RightsService } from '../../../core/rights.service.ts';
import { RightsWindowEditor } from '../../rights-window-editor.ts';
import { EMPTY_RIGHTS_DRAFT, inputOf, type RightsDraft } from '../../rights-window.model.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout, CollectionPane } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';
import { formatWhen } from '../../../core/format.ts';

/**
 * Schedule › Rights windows (EP-31): the channel's windows — when it may air an asset or a
 * category — each edited in the pane by the window editor. Listing is `asset:read` on the rights
 * group, creating `asset:write` on it; Scheduling enforces both.
 *
 * Nothing announces a window's change live (its only event is its audit record), so the grid is
 * read when the tab opens and on Refresh.
 */
@Component({
  selector: 'atlas-rights-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [FormsModule, CollectionLayout, CollectionPane, DataGrid, RightsWindowEditor],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('schedulePanel.view.rights')"
      icon="codicon-law"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [canCreate]="mayWrite()"
      [createLabel]="locale.t('rights.new')"
      [paneOpen]="paneOpen()"
      [paneTitle]="creating() ? locale.t('rights.new') : subjectOf(chosen())"
      [(filter)]="filter"
      (create)="startCreate()"
      (refresh)="load()"
      (closePane)="closePane()"
    >
      <p filters class="muted rule">{{ locale.t('rights.rule') }}</p>
      <atlas-data-grid
        grid
        [columns]="columns"
        [rows]="rows()"
        [rowId]="rowId"
        [selected]="selected()"
        [filter]="filter()"
        [empty]="locale.t('rights.none')"
        (chosen)="choose($event)"
      />
      @if (creating()) {
        <form detail class="create-form" (ngSubmit)="create()">
          <label>
            <span>{{ locale.t('rights.licenses') }}</span>
            <select name="subject" [(ngModel)]="draft.subject">
              <option value="asset">{{ locale.t('rights.subject.asset') }}</option>
              <option value="category">{{ locale.t('rights.subject.category') }}</option>
            </select>
          </label>
          <label>
            <span>{{ locale.t('rights.subjectId.' + draft.subject) }}</span>
            <input name="subjectId" [(ngModel)]="draft.subjectId" autocomplete="off" required />
          </label>
          <label>
            <span>{{ locale.t('rights.from') }}</span>
            <input type="datetime-local" name="from" [(ngModel)]="draft.from" required />
          </label>
          <label>
            <span>{{ locale.t('rights.to') }}</span>
            <input type="datetime-local" name="to" [(ngModel)]="draft.to" required />
          </label>
          <p class="muted">{{ locale.t('rights.localTime') }} {{ zone }}.</p>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button
            class="primary"
            type="submit"
            [disabled]="busy() || !draft.subjectId.trim() || !draft.from || !draft.to"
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
            <atlas-rights-window-editor [windowId]="key" [tabId]="paneIdOf(key)" />
          }
        </atlas-collection-pane>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
  styles: `
    .rule {
      margin: 0;
    }
  `,
})
export class RightsCollection extends CollectionBase<RightsWindow> {
  private readonly api = inject(RightsService);
  private readonly permissions = inject(PermissionService);
  readonly rowId = (w: RightsWindow): string => w.id;

  protected readonly zone = Intl.DateTimeFormat().resolvedOptions().timeZone;
  protected draft: RightsDraft = { ...EMPTY_RIGHTS_DRAFT };
  /** UX only — Scheduling enforces `asset:write` on the rights group, strictly. */
  protected readonly mayWrite = computed(() =>
    this.permissions.can('asset:write', { fieldGroup: 'rights' }),
  );
  protected readonly chosen = computed(() => this.rows().find((w) => w.id === this.selected()));

  protected readonly columns: readonly GridColumn<RightsWindow>[] = [
    {
      key: 'subject',
      label: this.locale.t('rights.licenses'),
      value: (w) => this.subjectOf(w),
    },
    {
      key: 'from',
      label: this.locale.t('rights.from'),
      value: (w) => formatWhen(this.locale.locale(), w.validFrom),
      sortValue: (w) => w.validFrom,
      width: '11rem',
    },
    {
      key: 'to',
      label: this.locale.t('rights.to'),
      value: (w) => formatWhen(this.locale.locale(), w.validTo),
      sortValue: (w) => w.validTo,
      width: '11rem',
    },
    {
      key: 'territory',
      label: this.locale.t('rights.territory'),
      value: (w) => w.territory ?? '',
      width: '8rem',
    },
  ];

  protected fetch() {
    return this.api.list();
  }

  protected subjectOf(w: RightsWindow | undefined): string {
    if (!w) return '';
    return `${this.locale.t(w.assetId ? 'rights.subject.asset' : 'rights.subject.category')} ${w.assetId ?? w.categoryId ?? ''}`;
  }

  /** Created, and the pane moves to it — where the rest of it is set. */
  protected create(): void {
    if (this.busy()) return;
    this.busy.set(true);
    this.createError.set(null);
    this.api.create(inputOf(this.draft)).subscribe({
      next: (w) => {
        this.draft = { ...EMPTY_RIGHTS_DRAFT };
        this.created(w);
      },
      error: (err: { error?: { message?: string } }) =>
        this.createFailed(err.error?.message ?? this.locale.t('admin.createError')),
    });
  }
}
