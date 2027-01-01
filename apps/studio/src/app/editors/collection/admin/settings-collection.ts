import { ChangeDetectionStrategy, Component } from '@angular/core';
import { inject } from '@angular/core';
import { catchError, combineLatest, map, of, take, type Observable } from 'rxjs';
import type { SettingView } from '../../../core/generated/mam.types.ts';
import {
  SETTINGS_AREAS,
  SettingsService,
  type SettingsArea,
} from '../../../core/settings.service.ts';
import { SettingsView } from '../../../panels/admin/settings-view.ts';
import { CollectionBase } from '../collection-base.ts';
import { CollectionLayout } from '../collection-layout.ts';
import { DataGrid, type GridColumn } from '../data-grid.ts';

/** One row: a setting and the owner area that serves it. */
interface SettingRow {
  readonly area: SettingsArea;
  readonly view: SettingView;
}

/**
 * Admin › Configuration › Settings (EP-33.3): every owner's Tier-3 settings in one grid — what
 * each resolves to and where from. The pane is the generated form for the chosen setting, one
 * line per level this person may write (the same view the side bar used, given one setting).
 */
@Component({
  selector: 'atlas-settings-collection',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [CollectionLayout, DataGrid, SettingsView],
  template: `
    <atlas-collection-layout
      [heading]="locale.t('admin.settings')"
      icon="codicon-settings"
      [count]="rows().length"
      [busy]="loading()"
      [loaded]="loaded()"
      [error]="error()"
      [paneOpen]="paneOpen()"
      [paneTitle]="paneName()"
      paneText="en"
      [(filter)]="filter"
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
        [empty]="locale.t('settings.none')"
        (chosen)="choose($event)"
      />
      @if (selected(); as key) {
        <div detail class="pane-view">
          <atlas-settings-view [only]="key" (changed)="load()" />
        </div>
      }
    </atlas-collection-layout>
  `,
  styleUrl: '../collection.scss',
  styles: `
    .pane-view {
      padding: var(--spacing-size120);
    }
  `,
})
export class SettingsCollection extends CollectionBase<SettingRow> {
  private readonly api = inject(SettingsService);
  readonly rowId = (r: SettingRow): string => `${r.area}.${r.view.key}`;

  protected readonly columns: readonly GridColumn<SettingRow>[] = [
    {
      key: 'label',
      label: this.locale.t('grid.label'),
      value: (r) => r.view.descriptor.label ?? r.view.key,
      // A service describes its settings in its code, and that is in English.
      text: () => 'en',
    },
    { key: 'key', label: this.locale.t('grid.key'), value: (r) => this.rowId(r), mono: true },
    { key: 'value', label: this.locale.t('settings.current'), value: (r) => this.shown(r.view) },
    {
      key: 'origin',
      label: this.locale.t('grid.origin'),
      value: (r) => this.locale.t(`settings.origin.${r.view.resolved.origin}`),
      width: '9rem',
    },
    {
      key: 'restart',
      label: this.locale.t('grid.state'),
      value: (r) => (r.view.descriptor.restart ? this.locale.t('settings.restart') : ''),
      tone: (r) => (r.view.descriptor.restart ? 'warning' : null),
      width: '10rem',
    },
  ];

  protected paneName(): string {
    const r = this.rows().find((row) => this.rowId(row) === this.selected());
    return r ? (r.view.descriptor.label ?? r.view.key) : '';
  }

  /** The resolved value as a person reads it; masked when sensitive. */
  private shown(view: SettingView): string {
    if (view.resolved.redacted) return '••••';
    const v = view.resolved.value;
    if (v === null || v === undefined || v === '') return this.locale.t('settings.unset');
    return typeof v === 'string' ? v : JSON.stringify(v);
  }

  /** Every owner's area at once; one that fails to read is left out, not the whole grid. */
  protected fetch(): Observable<readonly SettingRow[]> {
    // Once every source has answered — a read that never completes still fills the grid.
    return combineLatest(
      SETTINGS_AREAS.map((area) =>
        this.api.list(area).pipe(
          map((v) => v.settings.map((view) => ({ area, view }))),
          catchError(() => of([] as SettingRow[])),
        ),
      ),
    ).pipe(
      take(1),
      map((lists) =>
        lists
          .flat()
          .sort((a, b) =>
            `${a.area}.${a.view.descriptor.group ?? ''}.${a.view.key}`.localeCompare(
              `${b.area}.${b.view.descriptor.group ?? ''}.${b.view.key}`,
            ),
          ),
      ),
    );
  }
}
