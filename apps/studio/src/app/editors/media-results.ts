import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { ContentText } from '../core/content-text.directive.ts';
import type { Asset } from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { MediaBrowserStore, SEARCH_LIMIT } from '../core/media-browser.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { badgeOf } from './review.model.ts';
import { fill, formatWhen } from '../core/format.ts';
import { MediaTypeName } from '../core/format.pipes.ts';

/** The table's columns, in order. Every one sorts. */
export const COLUMNS = [
  'title',
  'mediaType',
  'state',
  'category',
  'genre',
  'duration',
  'fileType',
  'updated',
] as const;
export type Column = (typeof COLUMNS)[number];

/** `h:mm:ss`, or `m:ss` under an hour. */
export function formatDuration(seconds: number | undefined): string {
  if (seconds === undefined || !Number.isFinite(seconds) || seconds < 0) return '';
  const s = Math.round(seconds);
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const pad = (n: number) => String(n).padStart(2, '0');
  return h > 0 ? `${h}:${pad(m)}:${pad(s % 60)}` : `${m}:${pad(s % 60)}`;
}

/**
 * The Media page's results (studio-frontend.md §2) — an editor tab, not a side-bar list: a table
 * of what the Media panel's filters select, with what a reader chooses between (type, state, where
 * it is filed, genre, length, format, when it last changed). A row opens the asset in its own tab.
 *
 * The rows are {@link MediaBrowserStore}'s, newest first as MAM answers them; a column header sorts
 * what is LOADED, in the browser — it re-orders the page, it does not re-query.
 */
@Component({
  selector: 'atlas-media-results',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, MediaTypeName],
  template: `
    <header class="bar">
      <h2>{{ locale.t('workbench.panels.media') }}</h2>
      <p class="summary" aria-live="polite">{{ summary() }}</p>
    </header>

    @if (browser.error()) {
      <p class="error" role="alert">{{ browser.error() }}</p>
    } @else if (browser.loading() && rows().length === 0) {
      <p class="muted">{{ locale.t('mediaPanel.loading') }}</p>
    } @else if (rows().length === 0) {
      <!-- Two different questions: an empty channel is not a search that found nothing. -->
      <p class="muted">
        {{
          browser.filtering() || browser.query()
            ? locale.t('mediaPanel.noResults')
            : locale.t('mediaPanel.emptyChannel')
        }}
      </p>
    } @else {
      <div class="scroll">
        <table>
          <thead>
            <tr>
              @for (c of columns; track c) {
                <th
                  scope="col"
                  [attr.aria-sort]="
                    sort().column === c ? (sort().dir === 1 ? 'ascending' : 'descending') : null
                  "
                >
                  <button type="button" class="sort" (click)="sortBy(c)">
                    {{ locale.t('mediaBrowser.column.' + c) }}
                    @if (sort().column === c) {
                      <span
                        class="codicon"
                        [class.codicon-arrow-up]="sort().dir === 1"
                        [class.codicon-arrow-down]="sort().dir !== 1"
                        aria-hidden="true"
                      ></span>
                    }
                  </button>
                </th>
              }
            </tr>
          </thead>
          <tbody>
            @for (a of rows(); track a.id) {
              <tr
                tabindex="0"
                (click)="open(a)"
                (keydown.enter)="open(a)"
                [attr.aria-label]="a.title"
              >
                <td class="title" [atlasText]="a">{{ a.title }}</td>
                <td>{{ a.mediaType | mediaType }}</td>
                <td>
                  @if (badge(a); as b) {
                    <span class="state" [attr.data-tone]="b.tone">
                      {{ locale.t(b.key) }}
                      @if (b.days !== undefined) {
                        {{ b.days }}{{ locale.t('review.days') }}
                      }
                    </span>
                  } @else {
                    <span class="state">{{ locale.t('dashboard.state.' + a.state) }}</span>
                  }
                </td>
                <td>{{ cell(a, 'category') }}</td>
                <td>{{ cell(a, 'genre') }}</td>
                <td class="num">{{ cell(a, 'duration') }}</td>
                <td>
                  <code>{{ a.fileType }}</code>
                </td>
                <td class="num">{{ cell(a, 'updated') }}</td>
              </tr>
            }
          </tbody>
        </table>
      </div>
      @if (browser.cursor() && browser.mode() === 'browse') {
        <button
          type="button"
          class="more"
          [disabled]="browser.loading()"
          (click)="browser.loadMore()"
        >
          {{ locale.t('mediaPanel.loadMore') }}
        </button>
      }
    }
  `,
  styles: `
    :host {
      display: flex;
      flex-direction: column;
      block-size: 100%;
      padding: var(--spacing-size120);
      box-sizing: border-box;
    }
    .bar {
      display: flex;
      align-items: baseline;
      gap: var(--spacing-size120);
      margin-block-end: var(--spacing-size80);
    }
    .bar h2 {
      margin: 0;
      font-size: var(--font-size-heading3);
    }
    .summary {
      margin: 0;
      font-size: var(--font-size-label1);
      color: var(--color-fg-muted);
    }
    .scroll {
      flex: 1;
      overflow: auto;
    }
    table {
      inline-size: 100%;
      border-collapse: collapse;
      font-size: var(--font-size-label1);
    }
    th {
      position: sticky;
      inset-block-start: 0;
      text-align: start;
      background: var(--color-bg);
      border-block-end: 1px solid var(--color-border);
    }
    .sort {
      padding: var(--spacing-size40) var(--spacing-size80);
      color: var(--color-fg-muted);
      background: none;
      border: none;
      font: inherit;
      font-weight: 600;
      white-space: nowrap;
      cursor: pointer;
    }
    td {
      padding: var(--spacing-size40) var(--spacing-size80);
      border-block-end: 1px solid var(--color-border);
      white-space: nowrap;
    }
    td.title {
      white-space: normal;
      min-inline-size: 14rem;
      font-weight: 500;
    }
    td.num {
      font-variant-numeric: tabular-nums;
    }
    tbody tr {
      cursor: pointer;
    }
    tbody tr:hover,
    tbody tr:focus-visible {
      background: var(--color-bg-hover);
    }
    /* The hover tint alone is about 1.2:1: the focus colour draws the row, as the data grid does. */
    tbody tr:focus-visible {
      outline: none;
    }
    tbody tr:focus-visible > td {
      box-shadow:
        inset 0 1px var(--color-focus),
        inset 0 -1px var(--color-focus);
    }
    .state {
      font-size: var(--font-size-body2);
      color: var(--color-fg-muted);
    }
    .state[data-tone='ok'] {
      color: var(--color-success-text);
    }
    .state[data-tone='warning'] {
      color: var(--color-warning-text);
    }
    .state[data-tone='danger'] {
      color: var(--color-danger-text);
    }
    .more {
      align-self: start;
      margin-block-start: var(--spacing-size80);
      padding: var(--spacing-size40) var(--spacing-size120);
      color: var(--color-fg-muted);
      background: none;
      border: 1px dashed var(--color-border);
      border-radius: var(--radius-small);
      font: inherit;
      cursor: pointer;
    }
    .muted,
    .error {
      color: var(--color-fg-muted);
      font-size: var(--font-size-label1);
    }
    .error {
      color: var(--color-danger-text);
    }
  `,
})
export class MediaResults {
  protected readonly browser = inject(MediaBrowserStore);
  protected readonly locale = inject(LocaleService);
  private readonly editors = inject(EditorStore);

  protected readonly columns = COLUMNS;
  /** No column: MAM's order, newest first. */
  protected readonly sort = signal<{ column: Column | null; dir: 1 | -1 }>({
    column: null,
    dir: 1,
  });

  protected readonly rows = computed(() => {
    const { column, dir } = this.sort();
    const list = this.browser.assets();
    if (column === null) return list;
    const key = (a: Asset): string | number => {
      switch (column) {
        case 'duration':
          return a.durationSec ?? -1;
        case 'updated':
          return a.updatedAt;
        case 'title':
          return a.title;
        case 'mediaType':
        case 'fileType':
          return a[column];
        case 'state':
          return a.state;
        default:
          return this.cell(a, column);
      }
    };
    const collator = new Intl.Collator(this.locale.locale(), { numeric: true });
    return [...list].sort((x, y) => {
      const a = key(x);
      const b = key(y);
      const order =
        typeof a === 'number' && typeof b === 'number'
          ? a - b
          : collator.compare(String(a), String(b));
      return order * dir;
    });
  });

  protected readonly summary = computed(() => {
    const n = this.browser.assets().length;
    const key = this.browser.capped()
      ? 'mediaBrowser.capped'
      : this.browser.cursor()
        ? 'mediaBrowser.shownMore'
        : 'mediaBrowser.shown';
    return fill(this.locale.t(key), { n, limit: SEARCH_LIMIT }, this.locale.locale());
  });

  constructor() {
    this.browser.start();
  }

  protected sortBy(column: Column): void {
    this.sort.update((s) =>
      s.column !== column
        ? { column, dir: column === 'updated' ? -1 : 1 }
        : s.dir === 1
          ? { column, dir: -1 }
          : { column: null, dir: 1 },
    );
  }

  /** A cell's text — names for ids, and formats for numbers and dates. */
  protected cell(a: Asset, column: Column): string {
    const names = this.browser.names();
    switch (column) {
      case 'category':
        return a.categoryId ? (names[a.categoryId] ?? '') : '';
      case 'genre':
        return a.genre ? (names[a.genre] ?? '') : '';
      case 'duration':
        return formatDuration(a.durationSec);
      case 'updated':
        return formatWhen(this.locale.locale(), a.updatedAt);
      default:
        return String(a[column] ?? '');
    }
  }

  /** `Approved · expires in 12d`, `Expired — re-review`… (WS-H), when the review model has one. */
  protected badge(a: Asset) {
    return badgeOf(a, new Date());
  }

  protected open(a: Asset): void {
    this.editors.open({
      type: 'asset',
      resourceId: a.id,
      title: a.title,
      icon: 'codicon-file-media',
    });
  }
}
