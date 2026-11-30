import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { AssetsService } from '../core/assets.service.ts';
import type { Asset, Category } from '../core/generated/mam.types.ts';
import { categoryLabel, visibleRows } from '../core/category-tree.ts';
import {
  ASSET_STATES,
  FACETS,
  MEDIA_TYPES,
  MediaBrowserStore,
  type Facet,
} from '../core/media-browser.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';

/** How many values a facet shows before "Show all". */
export const FACET_PREVIEW = 8;

/** The results tab the panel drives — one per workbench, found again rather than opened twice. */
export const MEDIA_RESULTS_TAB = { type: 'media', resourceId: 'results', icon: '▦' } as const;

export interface FacetValue {
  value: string;
  label: string;
  count?: number;
  selected: boolean;
}

/**
 * The Media panel — the side bar of the Media page: every way to narrow the channel's media, and
 * nothing else. The RESULTS are an editor tab (`editors/media-results.ts`), opened when the panel
 * opens, because a list of titles in a side bar has no room for what a reader needs to choose
 * between them; the table has.
 *
 * Every facet MAM searches by is here with ALL its values — the category tree (#260), media type,
 * lifecycle state, the six vocabularies, tags and people — not only the values that happen to be on
 * the current page. A count beside a value is what the last search page held (MAM counts over the
 * page only, so it never discloses what the reader may not see); browsing shows none.
 */
@Component({
  selector: 'atlas-media-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.media') }}</h2>

    @if (canCreate()) {
      <details class="new-asset" [open]="creating()">
        <summary (click)="creating.set(!creating()); $event.preventDefault()">
          {{ locale.t('mediaPanel.newAsset') }}
        </summary>
        <form (submit)="$event.preventDefault(); create()">
          <label>
            <span>{{ locale.t('assetEditor.title') }}</span>
            <input
              name="title"
              autocomplete="off"
              [value]="newTitle()"
              (input)="newTitle.set($any($event.target).value)"
            />
          </label>
          <label>
            <span>{{ locale.t('assetEditor.mediaType') }}</span>
            <select name="mediaType" (change)="newMediaType.set($any($event.target).value)">
              @for (m of mediaTypes; track m) {
                <option [value]="m" [selected]="newMediaType() === m">
                  {{ locale.t('mediaBrowser.mediaType.' + m) }}
                </option>
              }
            </select>
          </label>
          <label>
            <span>{{ locale.t('mediaPanel.fileType') }}</span>
            <input
              name="fileType"
              autocomplete="off"
              placeholder="mxf"
              [value]="newFileType()"
              (input)="newFileType.set($any($event.target).value)"
            />
          </label>
          @if (selectedCategory(); as c) {
            <p class="muted">{{ locale.t('mediaPanel.inCategory') }} {{ label(c) }}</p>
          }
          <p class="muted">{{ locale.t('mediaPanel.newAssetHint') }}</p>
          @if (createError()) {
            <p class="error" role="alert">{{ createError() }}</p>
          }
          <button
            type="submit"
            class="create-asset"
            [disabled]="creatingBusy() || !newTitle().trim() || !newFileType().trim()"
          >
            {{ locale.t('admin.create') }}
          </button>
        </form>
      </details>
    }

    <label class="search">
      <span class="visually-hidden">{{ locale.t('mediaPanel.search') }}</span>
      <input
        type="search"
        [placeholder]="locale.t('mediaPanel.searchPlaceholder')"
        [value]="browser.query()"
        (input)="browser.setQuery($any($event.target).value)"
      />
    </label>

    <div class="presets">
      <button
        type="button"
        class="preset"
        [class.on]="browser.reviewQueue()"
        [attr.aria-pressed]="browser.reviewQueue()"
        (click)="browser.toggleReviewQueue()"
      >
        {{ locale.t('mediaPanel.needsReview') }}
      </button>
      <button type="button" class="preset results" (click)="openResults()">
        {{ locale.t('mediaBrowser.showResults') }}
      </button>
      @if (browser.filtering() || browser.query()) {
        <button type="button" class="preset clear" (click)="browser.clear()">
          {{ locale.t('mediaBrowser.clear') }}
        </button>
      }
    </div>

    <section class="facet" [attr.aria-label]="locale.t('search.facet.category')">
      <h3>{{ locale.t('search.facet.category') }}</h3>
      @if (rows().length === 0) {
        <p class="muted">{{ locale.t('mediaBrowser.noValues') }}</p>
      } @else {
        <nav class="tree">
          <button
            type="button"
            class="node all"
            [class.on]="!selectedCategory()"
            (click)="browser.selectCategory(undefined)"
          >
            {{ locale.t('mediaPanel.allMedia') }}
          </button>
          <ul role="tree">
            @for (row of rows(); track row.category.id) {
              <li
                role="treeitem"
                [attr.aria-expanded]="row.hasChildren ? row.expanded : null"
                [attr.aria-selected]="selectedCategory()?.id === row.category.id"
                [style.padding-inline-start.rem]="row.level * 0.75"
              >
                @if (row.hasChildren) {
                  <button
                    type="button"
                    class="twisty"
                    [attr.aria-label]="
                      locale.t(row.expanded ? 'mediaPanel.collapse' : 'mediaPanel.expand')
                    "
                    (click)="toggleNode(row.category.id)"
                  >
                    {{ row.expanded ? '▾' : '▸' }}
                  </button>
                } @else {
                  <span class="twisty"></span>
                }
                <button
                  type="button"
                  class="node"
                  [class.on]="selectedCategory()?.id === row.category.id"
                  [title]="row.category.path"
                  (click)="chooseCategory(row.category)"
                >
                  {{ label(row.category) }}
                  @if (countOf('category', row.category.id); as n) {
                    <span class="count">{{ n }}</span>
                  }
                </button>
              </li>
            }
          </ul>
        </nav>
      }
    </section>

    @for (g of groups(); track g.facet) {
      <details class="facet" [open]="g.open">
        <summary>
          <h3>{{ locale.t('search.facet.' + g.facet) }}</h3>
          @if (g.chosen > 0) {
            <span class="chosen">{{ g.chosen }}</span>
          }
        </summary>
        @if (g.values.length === 0) {
          <p class="muted">{{ locale.t('mediaBrowser.noValues') }}</p>
        }
        <ul class="values">
          @for (v of g.shown; track v.value) {
            <li>
              <label>
                <input
                  type="checkbox"
                  [checked]="v.selected"
                  (change)="browser.toggle(g.facet, v.value)"
                />
                <span class="value">{{ v.label }}</span>
                @if (v.count !== undefined) {
                  <span class="count">{{ v.count }}</span>
                }
              </label>
            </li>
          }
        </ul>
        @if (g.values.length > preview) {
          <button type="button" class="more" (click)="toggleAll(g.facet)">
            {{
              expandedFacets().has(g.facet)
                ? locale.t('mediaBrowser.showFewer')
                : locale.t('mediaBrowser.showAll').replace('{n}', '' + g.values.length)
            }}
          </button>
        }
      </details>
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .panel-title {
      margin: 0 0 var(--space-2);
      font-size: 0.75rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--color-fg-muted);
    }
    .search input {
      inline-size: 100%;
      padding: var(--space-1) var(--space-2);
      margin-block-end: var(--space-2);
      color: inherit;
      background: var(--color-bg-hover);
      border: 1px solid transparent;
      border-radius: var(--radius-md);
      box-sizing: border-box;
    }
    .search input:focus-visible {
      border-color: var(--color-accent);
      outline: none;
    }
    .presets {
      display: flex;
      flex-wrap: wrap;
      gap: var(--space-1);
      margin-block-end: var(--space-2);
    }
    .preset {
      padding: 0 var(--space-2);
      color: var(--color-fg-muted);
      background: none;
      border: 1px solid var(--color-border);
      border-radius: var(--radius-md);
      font: inherit;
      font-size: 0.75rem;
      line-height: 1.6;
      cursor: pointer;
    }
    .preset.on {
      color: var(--color-accent);
      border-color: currentColor;
    }
    .facet {
      margin-block-end: var(--space-2);
      font-size: 0.8125rem;
    }
    .facet h3 {
      display: inline;
      margin: 0;
      font-size: 0.6875rem;
      font-weight: 600;
      text-transform: uppercase;
      letter-spacing: 0.06em;
      color: var(--color-fg-muted);
    }
    section.facet h3 {
      display: block;
      margin-block-end: var(--space-1);
    }
    .facet summary {
      cursor: pointer;
      margin-block-end: var(--space-1);
    }
    .chosen {
      margin-inline-start: var(--space-1);
      padding: 0 var(--space-1);
      font-size: 0.6875rem;
      color: var(--color-accent);
      border: 1px solid currentColor;
      border-radius: 999px;
    }
    .values {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .values label {
      display: flex;
      gap: var(--space-1);
      align-items: center;
      padding-block: 1px;
      cursor: pointer;
    }
    .value {
      flex: 1;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .count {
      margin-inline-start: auto;
      padding-inline-start: var(--space-1);
      font-size: 0.6875rem;
      color: var(--color-fg-muted);
    }
    .more {
      padding: 0;
      color: var(--color-accent);
      background: none;
      border: none;
      font: inherit;
      font-size: 0.75rem;
      cursor: pointer;
    }
    .tree ul {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .tree li {
      display: flex;
      align-items: center;
    }
    .twisty {
      inline-size: 1.25rem;
      flex: none;
      padding: 0;
      color: var(--color-fg-muted);
      background: none;
      border: none;
      cursor: pointer;
    }
    .node {
      display: flex;
      flex: 1;
      overflow: hidden;
      padding: 0 var(--space-1);
      text-align: start;
      text-overflow: ellipsis;
      white-space: nowrap;
      color: inherit;
      background: none;
      border: none;
      border-radius: var(--radius-md);
      font: inherit;
      cursor: pointer;
    }
    .node:hover {
      background: var(--color-bg-hover);
    }
    .node.on {
      color: var(--color-accent);
      font-weight: 600;
    }
    .node.all {
      inline-size: 100%;
      margin-block-end: var(--space-1);
    }
    .muted,
    .error {
      margin: 0;
      color: var(--color-fg-muted);
      font-size: 0.75rem;
    }
    .error {
      color: var(--color-danger);
    }
    .new-asset {
      margin-block-end: var(--space-2);
      font-size: 0.8125rem;
    }
    .new-asset form {
      display: grid;
      gap: var(--space-1);
    }
    .new-asset label {
      display: grid;
    }
    .visually-hidden {
      position: absolute;
      inline-size: 1px;
      block-size: 1px;
      overflow: hidden;
      clip-path: inset(50%);
    }
  `,
})
export class MediaPanel {
  protected readonly browser = inject(MediaBrowserStore);
  private readonly assetsApi = inject(AssetsService);
  private readonly editors = inject(EditorStore);
  protected readonly locale = inject(LocaleService);
  private readonly session = inject(SessionStore);
  private readonly permissions = inject(PermissionService);

  protected readonly preview = FACET_PREVIEW;
  protected readonly mediaTypes = MEDIA_TYPES;

  // --- a new asset, metadata only (mam.yaml createAsset; asset:write) ----------------------------
  /** UX only — MAM enforces `asset:write` (and that the category takes media). */
  protected readonly canCreate = computed(() => {
    this.session.policy();
    return this.permissions.can('asset:write');
  });
  protected readonly creating = signal(false);
  protected readonly creatingBusy = signal(false);
  protected readonly createError = signal<string | null>(null);
  protected readonly newTitle = signal('');
  protected readonly newMediaType = signal<string>('video');
  protected readonly newFileType = signal('');

  /** The category tree (#260): what is expanded is the panel's; what is chosen is the store's. */
  private readonly expanded = signal<ReadonlySet<string>>(new Set());
  protected readonly rows = computed(() => visibleRows(this.browser.categories(), this.expanded()));
  protected readonly selectedCategory = computed(() => {
    const id = this.browser.filters().category?.[0];
    return id === undefined ? undefined : this.browser.categories().find((c) => c.id === id);
  });

  /** Facets whose whole value list is shown, past the first {@link FACET_PREVIEW}. */
  protected readonly expandedFacets = signal<ReadonlySet<Facet>>(new Set());

  /** Every facet but the tree, with ALL its values, the chosen ones and the last page's counts. */
  protected readonly groups = computed(() =>
    FACETS.filter((f) => f !== 'category').map((facet) => {
      const chosen = this.browser.filters()[facet] ?? [];
      const values: FacetValue[] = this.valuesOf(facet).map((v) => ({
        ...v,
        ...(this.countOf(facet, v.value) === undefined
          ? {}
          : { count: this.countOf(facet, v.value)! }),
        selected: chosen.includes(v.value),
      }));
      // A chosen value the lists no longer hold (a deprecated term) still shows, so it can be cleared.
      for (const value of chosen) {
        if (!values.some((v) => v.value === value)) {
          values.push({ value, label: this.browser.names()[value] ?? value, selected: true });
        }
      }
      const all = this.expandedFacets().has(facet);
      // Chosen values first in the preview, so one picked from "Show all" is still visible after.
      const ordered = [...values.filter((v) => v.selected), ...values.filter((v) => !v.selected)];
      return {
        facet,
        values,
        shown: all ? values : ordered.slice(0, FACET_PREVIEW),
        chosen: chosen.length,
        open: chosen.length > 0 || facet === 'mediaType' || facet === 'state',
      };
    }),
  );

  constructor() {
    this.browser.start();
    this.openResults();
  }

  /** Focus the results tab — opening it if it was closed. */
  protected openResults(): void {
    this.editors.open({
      ...MEDIA_RESULTS_TAB,
      title: this.locale.t('workbench.panels.media'),
    });
  }

  protected label(category: Category): string {
    return categoryLabel(category, this.locale.locale());
  }

  protected toggleNode(id: string): void {
    this.expanded.update((open) => {
      const next = new Set(open);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  /** Choose a category — and everything below it; choosing the chosen one clears it. */
  protected chooseCategory(category: Category): void {
    this.browser.selectCategory(
      this.selectedCategory()?.id === category.id ? undefined : category.id,
    );
    this.openResults();
  }

  protected toggleAll(facet: Facet): void {
    this.expandedFacets.update((open) => {
      const next = new Set(open);
      if (next.has(facet)) next.delete(facet);
      else next.add(facet);
      return next;
    });
  }

  protected countOf(facet: Facet, value: string): number | undefined {
    return this.browser.counts()[facet]?.[value];
  }

  /** Every value a facet can take, labelled in the reader's language. */
  private valuesOf(facet: Facet): { value: string; label: string }[] {
    const t = (key: string) => this.locale.t(key);
    const names = this.browser.names();
    switch (facet) {
      case 'mediaType':
        return MEDIA_TYPES.map((v) => ({ value: v, label: t(`mediaBrowser.mediaType.${v}`) }));
      case 'state':
        return ASSET_STATES.map((v) => ({ value: v, label: t(`dashboard.state.${v}`) }));
      case 'tag':
        // MAM matches a tag by its folded LABEL, which is therefore the value.
        return this.browser
          .tags()
          .filter((tag) => tag.label)
          .map((tag) => ({ value: tag.label!, label: tag.label! }));
      case 'person':
        return this.browser.people().map((p) => ({ value: p.id, label: p.name }));
      case 'category':
        return [];
      default:
        return (this.browser.terms()[facet] ?? []).map((term) => ({
          value: term.id,
          label: names[term.id] ?? term.key,
        }));
    }
  }

  /** Create it in the selected category (if any), then open it to fill in. */
  protected create(): void {
    const title = this.newTitle().trim();
    const fileType = this.newFileType().trim();
    if (!title || !fileType || this.creatingBusy()) return;
    const category = this.selectedCategory();
    this.creatingBusy.set(true);
    this.createError.set(null);
    this.assetsApi
      .create({
        title,
        mediaType: this.newMediaType(),
        fileType,
        ...(category ? { categoryId: category.id } : {}),
      })
      .subscribe({
        next: (asset) => {
          this.creatingBusy.set(false);
          this.creating.set(false);
          this.newTitle.set('');
          this.newFileType.set('');
          this.open(asset);
        },
        error: (err: { error?: { message?: string } }) => {
          this.creatingBusy.set(false);
          this.createError.set(err.error?.message ?? this.locale.t('mediaPanel.createError'));
        },
      });
  }

  private open(asset: Asset): void {
    this.editors.open({ type: 'asset', resourceId: asset.id, title: asset.title, icon: '▤' });
  }
}
