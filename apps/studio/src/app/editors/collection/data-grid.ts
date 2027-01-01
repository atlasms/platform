import {
  ChangeDetectionStrategy,
  Component,
  computed,
  ElementRef,
  inject,
  input,
  output,
  signal,
} from '@angular/core';
import type { ContentSource } from '../../core/content-language.ts';
import { ContentText } from '../../core/content-text.directive.ts';
import { LocaleService } from '../../core/locale.service.ts';

/** A status word's colour: the kit's `-text` tokens (styles/_controls.scss `.decoration`). */
export type Tone = 'danger' | 'warning' | 'success' | null;

/** One column of a grid. */
export interface GridColumn<T> {
  readonly key: string;
  /** Already translated. */
  readonly label: string;
  /** What the cell shows, as text — also what the filter reads, and the sort unless {@link sortValue}. */
  readonly value: (row: T) => string;
  /**
   * What the sort compares, when the text would sort wrong: a moment written in the person's
   * calendar (`Dec 26, 2026`, `۵ دی ۱۴۰۵`) sorts by its ISO form, not alphabetically.
   */
  readonly sortValue?: (row: T) => string;
  readonly tone?: (row: T) => Tone;
  /** Ids, keys, paths: the monospace face. */
  readonly mono?: boolean;
  /** Whose text the cells hold, when it is the customer's prose (EP-45.11): a title, a message. */
  readonly text?: (row: T) => ContentSource;
  /**
   * The column's least width (a CSS length); the default shares the room. It grows to fit its
   * widest cell, so a date or a name set wider — text spacing (WCAG 1.4.12), a longer language —
   * is never cut off: the grid scrolls sideways instead. The track is `max-content` and the width
   * is the header's least size; `minmax(width, max-content)` would stop at the width whenever the
   * grid had less room than its columns wanted, which is when a pane is open.
   */
  readonly width?: string;
  readonly align?: 'end';
}

/**
 * A view's items as a GRID (#768): a header that sorts, a row per item, the chosen one selected.
 * Rows are filtered by the tab's filter box over every column's text. ↑/↓ choose the next row; the
 * click and the keys say the same thing — "this one" — and the tab shows it in its pane.
 */
@Component({
  selector: 'atlas-data-grid',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText],
  host: { '(keydown)': 'onKey($event)' },
  template: `
    <table class="grid" [style.--columns]="tracks()">
      <thead>
        <tr>
          @for (c of columns(); track c.key) {
            <th
              scope="col"
              [class.end]="c.align === 'end'"
              [style.min-inline-size]="c.width ?? null"
              [attr.aria-sort]="
                sortKey() === c.key ? (descending() ? 'descending' : 'ascending') : null
              "
            >
              <button type="button" class="sort" (click)="sortBy(c.key)">
                {{ c.label }}
                @if (sortKey() === c.key) {
                  <span
                    class="codicon"
                    [class.codicon-arrow-down]="descending()"
                    [class.codicon-arrow-up]="!descending()"
                    aria-hidden="true"
                  ></span>
                }
              </button>
            </th>
          }
        </tr>
      </thead>
      <tbody>
        @for (row of shown(); track rowId()(row)) {
          <tr
            [attr.data-row]="rowId()(row)"
            [attr.aria-selected]="rowId()(row) === selected() ? 'true' : null"
            [attr.tabindex]="rowId()(row) === focusRow() ? 0 : -1"
            (click)="choose(row)"
          >
            @for (c of columns(); track c.key) {
              <td
                [class.mono]="c.mono"
                [class.end]="c.align === 'end'"
                [attr.data-tone]="c.tone ? c.tone(row) : null"
                [title]="c.value(row)"
                [atlasText]="c.text ? c.text(row) : false"
              >
                @if (c.mono) {
                  <!-- A path keeps its leading slash in front in a right-to-left page. -->
                  <bdi>{{ c.value(row) }}</bdi>
                } @else {
                  {{ c.value(row) }}
                }
              </td>
            }
          </tr>
        } @empty {
          <tr class="empty">
            <td [attr.colspan]="columns().length">
              {{ filter().trim() ? locale.t('grid.noMatch') : empty() }}
            </td>
          </tr>
        }
      </tbody>
    </table>
  `,
  styles: `
    :host {
      display: block;
      min-block-size: 0;
      overflow: auto;
    }
    .grid {
      display: grid;
      grid-template-columns: var(--columns);
      inline-size: 100%;
      border-collapse: collapse;
    }
    thead,
    tbody {
      display: contents;
    }
    /* A row is a subgrid row, not display: contents — an element with no box cannot take the
       focus, so rows were out of reach of Tab and the arrows in a real browser (EP-45.3; jsdom
       lays nothing out, so no spec saw it). Its cells still line up with every other row's. */
    tr {
      display: grid;
      grid-column: 1 / -1;
      grid-template-columns: subgrid;
    }
    /* The header row sticks, not its cells: a sticky box stays inside its parent's. */
    thead tr {
      position: sticky;
      z-index: 1;
      inset-block-start: 0;
    }
    th,
    td {
      min-inline-size: 0;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      line-height: var(--size-row);
      padding: 0 var(--spacing-size80);
      text-align: start;
    }
    th {
      padding: 0;
      border-block-end: var(--size-stroke) solid var(--color-border);
      background: var(--color-bg);
      font-weight: 400;
    }
    .sort {
      display: flex;
      align-items: center;
      gap: var(--spacing-size20);
      inline-size: 100%;
      padding: 0 var(--spacing-size80);
      border: 0;
      border-radius: 0;
      font-size: var(--font-size-body2);
      font-weight: 700;
      line-height: var(--size-row);
      text-transform: uppercase;
      color: var(--color-fg-muted);
      background: none;
    }
    .sort:hover:not(:disabled) {
      color: var(--color-fg);
      background: var(--color-bg-hover);
    }
    th.end .sort {
      justify-content: flex-end;
    }
    td.end {
      text-align: end;
    }
    td.mono {
      font-family: var(--font-mono);
      font-size: var(--font-size-code);
    }
    td[data-tone='danger'] {
      color: var(--color-danger-text);
    }
    td[data-tone='warning'] {
      color: var(--color-warning-text);
    }
    td[data-tone='success'] {
      color: var(--color-success-text);
    }
    tbody tr {
      cursor: pointer;
    }
    tbody tr:not(.empty):hover > td {
      background: var(--color-bg-hover);
    }
    tbody tr[aria-selected='true'] > td {
      color: var(--color-fg-selected);
      background: var(--color-bg-selected);
    }
    /* The fill alone is about 1.3:1: the selection's edge is 3:1 (WCAG 1.4.11). Focused, the row
       draws the focus colour instead. */
    tbody tr[aria-selected='true'] {
      outline: var(--size-stroke) solid var(--color-border-selected);
      outline-offset: -1px;
    }
    tbody tr:focus-visible {
      outline: none;
    }
    tbody tr:focus-visible > td {
      box-shadow:
        inset 0 1px var(--color-focus),
        inset 0 -1px var(--color-focus);
    }
    tr.empty > td {
      grid-column: 1 / -1;
      padding: var(--spacing-size160) var(--spacing-size80);
      color: var(--color-fg-muted);
      cursor: default;
    }
  `,
})
export class DataGrid<T> {
  protected readonly locale = inject(LocaleService);
  private readonly host = inject<ElementRef<HTMLElement>>(ElementRef);

  readonly columns = input.required<readonly GridColumn<T>[]>();
  readonly rows = input.required<readonly T[]>();
  readonly rowId = input.required<(row: T) => string>();
  readonly selected = input<string | null>(null);
  readonly filter = input<string>('');
  /** What an empty grid says when no filter hides anything. */
  readonly empty = input<string>('');
  readonly chosen = output<T>();

  protected readonly sortKey = signal<string | null>(null);
  protected readonly descending = signal(false);

  protected readonly tracks = computed(() =>
    this.columns()
      .map((c) => (c.width ? 'max-content' : 'minmax(8rem, 1fr)'))
      .join(' '),
  );

  protected readonly shown = computed<readonly T[]>(() => {
    const words = this.filter().trim().toLocaleLowerCase();
    const columns = this.columns();
    let rows = words
      ? this.rows().filter((r) =>
          columns.some((c) => c.value(r).toLocaleLowerCase().includes(words)),
        )
      : [...this.rows()];
    const column = columns.find((c) => c.key === this.sortKey());
    if (column) {
      const collator = new Intl.Collator(this.locale.locale(), { numeric: true });
      const key = column.sortValue ?? column.value;
      rows = rows.sort((a, b) => collator.compare(key(a), key(b)));
      if (this.descending()) rows.reverse();
    }
    return rows;
  });

  protected readonly focusRow = computed(() => {
    const ids = this.shown().map((r) => this.rowId()(r));
    const selected = this.selected();
    return selected && ids.includes(selected) ? selected : (ids[0] ?? null);
  });

  protected sortBy(key: string): void {
    if (this.sortKey() === key) this.descending.update((d) => !d);
    else {
      this.sortKey.set(key);
      this.descending.set(false);
    }
  }

  protected choose(row: T): void {
    this.chosen.emit(row);
  }

  protected onKey(event: KeyboardEvent): void {
    // Enter on a row chooses it — the keyboard's click; the collection layout then moves the focus
    // into the pane (EP-45.3).
    if (event.key === 'Enter') {
      const id = (event.target as HTMLElement).closest<HTMLElement>('tr[data-row]')?.dataset['row'];
      const row = id === undefined ? undefined : this.shown().find((r) => this.rowId()(r) === id);
      if (row) this.chosen.emit(row);
      return;
    }
    if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
    const rows = this.shown();
    if (rows.length === 0) return;
    const at = rows.findIndex((r) => this.rowId()(r) === this.focusRow());
    const next =
      rows[Math.min(rows.length - 1, Math.max(0, at + (event.key === 'ArrowDown' ? 1 : -1)))];
    if (!next) return;
    event.preventDefault();
    this.chosen.emit(next);
    const id = this.rowId()(next);
    queueMicrotask(() =>
      this.host.nativeElement.querySelector<HTMLElement>(`[data-row="${CSS.escape(id)}"]`)?.focus(),
    );
  }
}
