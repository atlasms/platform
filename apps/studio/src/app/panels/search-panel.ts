import {
  ChangeDetectionStrategy,
  Component,
  afterNextRender,
  computed,
  inject,
  signal,
  viewChild,
  type ElementRef,
} from '@angular/core';
import { ContentText } from '../core/content-text.directive.ts';
import { AssetsService } from '../core/assets.service.ts';
import { CategoriesService } from '../core/categories.service.ts';
import { categoryLabel } from '../core/category-tree.ts';
import type { Asset, VocabularyName } from '../core/generated/mam.types.ts';
import { PeopleService } from '../core/people.service.ts';
import { termLabel, VocabulariesService } from '../core/vocabularies.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { LocaleService } from '../core/locale.service.ts';
import { Num } from '../core/format.pipes.ts';

/** The facets the panel offers chips for, in order (MAM's FACETS, less the bookkeeping ones). */
const SHOWN_FACETS = [
  'category',
  'genre',
  'subject',
  'classification',
  'structure',
  'supply-type',
  'production-group',
  'tag',
  'person',
  'state',
] as const;
const FACET_VOCABULARIES: readonly VocabularyName[] = [
  'genre',
  'subject',
  'classification',
  'structure',
  'supply-type',
  'production-group',
];

@Component({
  selector: 'atlas-search-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  imports: [ContentText, Num],
  template: `
    <h2 class="panel-title">{{ locale.t('search.title') }}</h2>

    <label class="search">
      <span class="sr-only">{{ locale.t('search.placeholder') }}</span>
      <input
        type="search"
        [placeholder]="locale.t('search.placeholder')"
        [value]="query()"
        (input)="onQuery($any($event.target).value)"
        (keydown.enter)="onEnter()"
        #queryField
      />
    </label>

    <!-- EP-28.6: the facets of the current page — a chip filters by it (AND across, OR within). -->
    @if (facetGroups().length > 0) {
      <div class="facets">
        @for (g of facetGroups(); track g.facet) {
          <div class="facet">
            <span class="facet-name">{{ locale.t('search.facet.' + g.facet) }}</span>
            @for (v of g.values; track v.value) {
              <button
                type="button"
                class="chip"
                [class.on]="v.selected"
                [attr.aria-pressed]="v.selected"
                (click)="toggle(g.facet, v.value)"
              >
                {{ label(g.facet, v.value) }} <span class="count">{{ v.count | num }}</span>
              </button>
            }
          </div>
        }
      </div>
    }

    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    } @else if (loading()) {
      <p class="muted">{{ locale.t('search.loading') }}</p>
    } @else if (assets().length === 0 && (query().trim() !== '' || filtering())) {
      <p class="muted">{{ locale.t('search.noResults') }}</p>
    } @else if (assets().length > 0) {
      <ul class="list">
        @for (asset of assets(); track asset.id) {
          <li>
            <button type="button" class="list-row" (click)="open(asset)">
              <span class="label" [atlasText]="asset">{{ asset.title }}</span>
              @if (asset.state) {
                <span class="tag state">{{ locale.t('dashboard.state.' + asset.state) }}</span>
              }
            </button>
          </li>
        }
      </ul>
    } @else {
      <p class="muted">{{ locale.t('search.emptyHint') }}</p>
    }
  `,
  styles: `
    :host {
      display: grid;
      align-content: start;
      gap: var(--spacing-size80);
    }
    .facets {
      display: grid;
      gap: var(--spacing-size40);
    }
    .facet {
      display: flex;
      flex-wrap: wrap;
      gap: var(--spacing-size40);
      align-items: center;
      font-size: var(--font-size-body2);
    }
    .facet-name {
      color: var(--color-fg-muted);
    }
    .chip {
      padding: 1px var(--spacing-size60);
      font-size: var(--font-size-body2);
    }
    /* A toggle that is on (toggle.css): the input option's colours. */
    .chip.on {
      color: var(--color-input-option-fg);
      background: var(--color-input-option-bg);
      border-color: var(--color-input-option-border);
    }
    .count {
      color: var(--color-fg-muted);
    }
    .search input {
      inline-size: 100%;
    }
    .muted,
    .error {
      margin: 0;
    }
    /* Results as list rows (list.css): 22px, the hover tint, reaching the side bar's edges. */
    .items {
      list-style: none;
      margin: 0 calc(-1 * var(--spacing-size120));
      padding: 0;
    }
    .items li button {
      display: flex;
      align-items: center;
      gap: var(--spacing-size80);
      inline-size: 100%;
      block-size: var(--size-row);
      padding: 0 var(--spacing-size120) 0 var(--spacing-size200);
      border: 0;
      border-radius: 0;
      font-size: var(--font-size-body1);
      text-align: start;
      color: inherit;
      background: none;
    }
    .items li button:hover:not(:disabled) {
      background: var(--color-bg-hover);
    }
    .items li button:focus-visible {
      outline-offset: -1px;
    }
    .title {
      flex: 1;
      white-space: nowrap;
      overflow: hidden;
      text-overflow: ellipsis;
    }
    .actions button {
      flex: 1;
    }
  `,
})
export class SearchPanel {
  private readonly assetsApi = inject(AssetsService);
  private readonly categoriesApi = inject(CategoriesService);
  private readonly vocabularies = inject(VocabulariesService);
  private readonly peopleApi = inject(PeopleService);
  private readonly editors = inject(EditorStore);
  protected readonly locale = inject(LocaleService);
  private readonly queryInput = viewChild<ElementRef<HTMLInputElement>>('queryField');

  constructor() {
    // Opening the Search panel is asking to type a query, so the field takes focus — as VS Code's
    // does. Not `autofocus`: a browser honours that once per document load, so it only ever worked
    // when Studio happened to load straight onto /search, never when the panel was opened.
    afterNextRender(() => this.queryInput()?.nativeElement.focus());
    // The names a facet chip shows: categories and the terms of every vocabulary that is a facet.
    // A failed read leaves the id on the chip, which still filters correctly.
    this.categoriesApi.list(true).subscribe({
      next: (all) =>
        this.names.update((n) => ({
          ...n,
          ...Object.fromEntries(all.map((c) => [c.id, categoryLabel(c, this.locale.locale())])),
        })),
      error: () => undefined,
    });
    this.peopleApi.list(true).subscribe({
      next: (people) =>
        this.names.update((n) => ({
          ...n,
          ...Object.fromEntries(people.map((p) => [p.id, p.name])),
        })),
      error: () => undefined,
    });
    for (const vocabulary of FACET_VOCABULARIES) {
      this.vocabularies.list(vocabulary, true).subscribe({
        next: (terms) =>
          this.names.update((n) => ({
            ...n,
            ...Object.fromEntries(terms.map((t) => [t.id, termLabel(t, this.locale.locale())])),
          })),
        error: () => undefined,
      });
    }
  }

  protected readonly assets = signal<Asset[]>([]);
  protected readonly query = signal('');
  /** The chosen facet values (EP-28.6). */
  protected readonly filters = signal<Record<string, string[]>>({});
  /** The counts the last page came back with. */
  private readonly counts = signal<Record<string, Record<string, number>>>({});
  /** Display names for term ids and category ids, read once. */
  private readonly names = signal<Record<string, string>>({});
  protected readonly filtering = computed(() =>
    Object.values(this.filters()).some((v) => v.length > 0),
  );
  /** Each facet with its values: those on the page with their counts, and any chosen ones. */
  protected readonly facetGroups = computed(() => {
    const counts = this.counts();
    const chosen = this.filters();
    return SHOWN_FACETS.map((facet) => {
      const values = new Map(Object.entries(counts[facet] ?? {}));
      for (const v of chosen[facet] ?? []) if (!values.has(v)) values.set(v, 0);
      return {
        facet,
        values: [...values].map(([value, count]) => ({
          value,
          count,
          selected: (chosen[facet] ?? []).includes(value),
        })),
      };
    }).filter((g) => g.values.length > 0);
  });
  protected readonly loading = signal(false);
  protected readonly error = signal<string | null>(null);

  /**
   * Guards against an out-of-order response overwriting a newer one — the same shape the media
   * panel uses, and for the same reason: typing "foo" fires three searches and they can return in
   * any order.
   */
  private requestId = 0;

  protected onQuery(value: string): void {
    this.query.set(value);
    this.run(++this.requestId, value);
  }

  protected toggle(facet: string, value: string): void {
    this.filters.update((f) => {
      const current = f[facet] ?? [];
      const next = current.includes(value)
        ? current.filter((v) => v !== value)
        : [...current, value];
      return { ...f, [facet]: next };
    });
    this.run(++this.requestId, this.query());
  }

  protected label(facet: string, value: string): string {
    return facet === 'tag' || facet === 'state' || facet === 'mediaType'
      ? value
      : (this.names()[value] ?? value);
  }

  protected onEnter(): void {
    // Re-runs the search rather than waiting for the debounce a future story will add. It MUST
    // take a new id: reusing the current one leaves two in-flight requests that both pass the
    // staleness check, and then the slower one wins — which is the exact race the id prevents.
    this.run(++this.requestId, this.query());
  }

  protected open(asset: Asset): void {
    this.editors.open({
      type: 'asset',
      resourceId: asset.id,
      title: asset.title,
      icon: 'codicon-file-media',
    });
  }

  private run(id: number, q: string): void {
    const trimmed = q.trim();
    const facets = Object.fromEntries(
      Object.entries(this.filters()).filter(([, v]) => v.length > 0),
    );
    if (trimmed === '' && Object.keys(facets).length === 0) {
      this.assets.set([]);
      this.counts.set({});
      this.loading.set(false);
      return;
    }

    this.loading.set(true);
    this.error.set(null);

    this.assetsApi
      .advancedSearch({ ...(trimmed ? { q: trimmed } : {}), facets, limit: 100 })
      .subscribe({
        next: (page) => {
          if (id !== this.requestId) return;
          this.assets.set(page.items);
          this.counts.set(page.facets ?? {});
          this.loading.set(false);
        },
        error: () => {
          if (id !== this.requestId) return;
          this.error.set(this.locale.t('search.error'));
          this.loading.set(false);
        },
      });
  }
}
