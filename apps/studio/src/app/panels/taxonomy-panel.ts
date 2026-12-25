import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { CategoriesService } from '../core/categories.service.ts';
import { categoryLabel, visibleRows } from '../core/category-tree.ts';
import type {
  Category,
  Person,
  VocabularyName,
  VocabularyTerm,
} from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PeopleService } from '../core/people.service.ts';
import { PermissionService } from '../core/permission.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { termLabel, VOCABULARY_NAMES, VocabulariesService } from '../core/vocabularies.service.ts';

type TaxonomyView = 'categories' | 'vocabularies' | 'people';

/** What reveals each view. The panel is revealed by any of these (panels.ts). */
export const TAXONOMY_VIEWS: readonly { id: TaxonomyView; permissions: readonly string[] }[] = [
  { id: 'categories', permissions: ['taxonomy:read'] },
  { id: 'vocabularies', permissions: ['taxonomy:read'] },
  { id: 'people', permissions: ['people:read'] },
];
export const TAXONOMY_PERMISSIONS: readonly string[] = ['taxonomy:read', 'people:read'];

/**
 * The People & Taxonomy panel (studio-frontend.md §2): the channel's classification READ by
 * anyone who works with it — the category tree with what each category sets for its media and its
 * policies, the controlled vocabularies, and the people register. Editing is Admin's (by
 * `taxonomy:admin` / `people:admin`); this is for the many who classify media and need to see
 * what the terms are, not change them. Deprecated entries are not offered here.
 */
@Component({
  selector: 'atlas-taxonomy-panel',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <h2 class="panel-title">{{ locale.t('workbench.panels.taxonomy') }}</h2>
    <nav
      class="views section-tabs"
      role="tablist"
      [attr.aria-label]="locale.t('workbench.panels.taxonomy')"
    >
      @for (v of views(); track v) {
        <button
          type="button"
          role="tab"
          [attr.aria-selected]="current() === v"
          [class.active]="current() === v"
          (click)="choose(v)"
        >
          {{ locale.t('taxonomyPanel.view.' + v) }}
        </button>
      }
    </nav>

    @if (error()) {
      <p class="error" role="alert">{{ error() }}</p>
    }

    @switch (current()) {
      @case ('categories') {
        @if (categories().length === 0) {
          <p class="muted">{{ locale.t('categories.none') }}</p>
        }
        <ul class="tree" role="tree">
          @for (row of rows(); track row.category.id) {
            <li
              role="treeitem"
              [attr.aria-expanded]="row.hasChildren ? row.expanded : null"
              [attr.aria-selected]="shown()?.id === row.category.id"
              [style.--depth]="row.level"
            >
              <div class="row">
                @if (row.hasChildren) {
                  <button type="button" class="twist" (click)="toggle(row.category.id)">
                    <span
                      class="codicon"
                      [class.codicon-chevron-down]="row.expanded"
                      [class.codicon-chevron-right]="!row.expanded"
                      [class.flip]="!row.expanded"
                      aria-hidden="true"
                    ></span>
                  </button>
                } @else {
                  <span class="twist"></span>
                }
                <button type="button" class="name" (click)="show(row.category)">
                  {{ label(row.category) }}
                </button>
                <code class="muted">{{ row.category.path }}</code>
              </div>
              @if (shown()?.id === row.category.id) {
                <dl class="details">
                  @if (row.category.description) {
                    <dt>{{ locale.t('categories.description') }}</dt>
                    <dd>{{ row.category.description }}</dd>
                  }
                  <dt>{{ locale.t('categories.reviewNeeded') }}</dt>
                  <dd>{{ policy(row.category.reviewNeeded) }}</dd>
                  @if (row.category.defaultExpiry) {
                    <dt>{{ locale.t('categories.defaultExpiry') }}</dt>
                    <dd>{{ row.category.defaultExpiry }}</dd>
                  }
                  @if (row.category.keepDuration) {
                    <dt>{{ locale.t('categories.keepDuration') }}</dt>
                    <dd>{{ row.category.keepDuration }}</dd>
                  }
                  @if (!row.category.mediaAddable) {
                    <dt>{{ locale.t('categories.noMedia') }}</dt>
                    <dd>—</dd>
                  }
                  @for (d of defaultsOf(row.category); track d.key) {
                    <dt>{{ locale.t('categories.default.' + d.key) }}</dt>
                    <dd>{{ d.value }}</dd>
                  }
                </dl>
              }
            </li>
          }
        </ul>
      }
      @case ('vocabularies') {
        <label class="pick">
          <span>{{ locale.t('vocab.vocabulary') }}</span>
          <select (change)="pickVocabulary($any($event.target).value)">
            @for (v of vocabularies; track v) {
              <option [value]="v" [selected]="vocabulary() === v">
                {{ locale.t('vocab.name.' + v) }}
              </option>
            }
          </select>
        </label>
        @if (terms().length === 0) {
          <p class="muted">{{ locale.t('vocab.none') }}</p>
        }
        <ul class="items">
          @for (t of terms(); track t.id) {
            <li class="term">
              <span class="title">{{ termName(t) }}</span>
              <code class="muted">{{ t.key }}</code>
            </li>
          }
        </ul>
      }
      @case ('people') {
        @if (people().length === 0) {
          <p class="muted">{{ locale.t('people.none') }}</p>
        }
        <ul class="items">
          @for (p of people(); track p.id) {
            <li class="person">{{ p.name }}</li>
          }
        </ul>
      }
    }
  `,
  styles: `
    :host {
      display: block;
    }
    .tree,
    .items {
      list-style: none;
      margin: 0;
      padding: 0;
    }
    .tree {
      margin-inline: calc(-1 * var(--spacing-size120));
    }
    .tree > li {
      padding-inline-start: calc(var(--depth, 0) * 8px + var(--spacing-size120));
    }
    /* A tree row (list.css): 22px, the hover tint, the selection in VS Code's colours. */
    .row {
      display: flex;
      gap: var(--spacing-size60);
      align-items: center;
      block-size: var(--size-row);
      margin-inline-start: calc(-1 * (var(--depth, 0) * 8px + var(--spacing-size120)));
      padding-inline-start: calc(var(--depth, 0) * 8px + var(--spacing-size120));
      white-space: nowrap;
    }
    .row:hover {
      background: var(--color-bg-hover);
    }
    li[aria-selected='true'] > .row {
      color: var(--color-fg-selected);
      background: var(--color-bg-selected);
    }
    .twist {
      display: inline-grid;
      place-items: center;
      flex: none;
      inline-size: 16px;
    }
    .twist,
    .name {
      padding: 0;
      border: 0;
      border-radius: 0;
      font-size: var(--font-size-body1);
      color: inherit;
      background: none;
    }
    .twist:hover:not(:disabled),
    .name:hover:not(:disabled) {
      background: none;
    }
    .row code {
      overflow: hidden;
      text-overflow: ellipsis;
      background: none;
    }
    .details {
      display: grid;
      grid-template-columns: auto 1fr;
      gap: 2px var(--spacing-size80);
      margin: var(--spacing-size40) var(--spacing-size120) var(--spacing-size80) 22px;
      font-size: var(--font-size-body2);
    }
    .details dt {
      color: var(--color-fg-muted);
    }
    .details dd {
      margin: 0;
    }
    .items li {
      padding-block: 2px;
      display: flex;
      gap: var(--spacing-size40);
    }
    .pick {
      display: flex;
      gap: var(--spacing-size40);
      align-items: center;
      font-size: var(--font-size-body2);
      margin-block-end: var(--spacing-size40);
    }
  `,
})
export class TaxonomyPanel {
  private readonly categoriesApi = inject(CategoriesService);
  private readonly vocabulariesApi = inject(VocabulariesService);
  private readonly peopleApi = inject(PeopleService);
  private readonly permissions = inject(PermissionService);
  private readonly session = inject(SessionStore);
  protected readonly locale = inject(LocaleService);

  protected readonly vocabularies = VOCABULARY_NAMES;
  protected readonly views = computed<readonly TaxonomyView[]>(() => {
    this.session.policy();
    return TAXONOMY_VIEWS.filter((v) => this.permissions.canAny(v.permissions)).map((v) => v.id);
  });
  private readonly view = signal<TaxonomyView | null>(null);
  protected readonly current = computed<TaxonomyView | undefined>(() => {
    const chosen = this.view();
    const views = this.views();
    return chosen !== null && views.includes(chosen) ? chosen : views[0];
  });

  protected readonly categories = signal<Category[]>([]);
  private readonly expanded = signal<ReadonlySet<string>>(new Set());
  protected readonly rows = computed(() => visibleRows(this.categories(), this.expanded()));
  protected readonly shown = signal<Category | null>(null);
  protected readonly vocabulary = signal<VocabularyName>('genre');
  protected readonly terms = signal<VocabularyTerm[]>([]);
  protected readonly people = signal<Person[]>([]);
  protected readonly error = signal<string | null>(null);
  /** Term labels by id, every vocabulary — to name a category's default by its term, not its id. */
  private readonly termNames = signal<Record<string, string>>({});
  private loaded = new Set<TaxonomyView>();

  constructor() {
    const first = this.current();
    if (first) this.load(first);
  }

  protected choose(v: TaxonomyView): void {
    this.view.set(v);
    this.load(v);
  }

  protected toggle(id: string): void {
    const next = new Set(this.expanded());
    if (next.has(id)) next.delete(id);
    else next.add(id);
    this.expanded.set(next);
  }

  protected show(c: Category): void {
    this.shown.set(this.shown()?.id === c.id ? null : c);
  }

  protected label(c: Category): string {
    return categoryLabel(c, this.locale.locale());
  }

  protected termName(t: VocabularyTerm): string {
    return termLabel(t, this.locale.locale());
  }

  protected policy(reviewNeeded: boolean | undefined): string {
    return this.locale.t(
      reviewNeeded === undefined
        ? 'categories.inherit'
        : reviewNeeded
          ? 'categories.yes'
          : 'categories.no',
    );
  }

  /** A category's own media defaults, each named — a term by its label, a list joined. */
  protected defaultsOf(c: Category): { key: string; value: string }[] {
    const d = (c.defaults ?? {}) as Record<string, unknown>;
    const name = (id: unknown) => this.termNames()[String(id)] ?? String(id);
    const out: { key: string; value: string }[] = [];
    for (const key of ['structureId', 'genre', 'supplyType', 'productionGroup', 'productionDate']) {
      if (typeof d[key] === 'string' && d[key] !== '') out.push({ key, value: name(d[key]) });
    }
    for (const key of ['subjectIds', 'classificationIds']) {
      const list = d[key];
      if (Array.isArray(list) && list.length > 0)
        out.push({ key, value: list.map(name).join(', ') });
    }
    if (Array.isArray(d['tags']) && d['tags'].length > 0) {
      out.push({ key: 'tags', value: (d['tags'] as string[]).join(', ') });
    }
    return out;
  }

  protected pickVocabulary(v: VocabularyName): void {
    this.vocabulary.set(v);
    this.vocabulariesApi.list(v).subscribe({
      next: (terms) => this.terms.set(terms),
      error: () => this.error.set(this.locale.t('admin.loadError')),
    });
  }

  private load(v: TaxonomyView): void {
    if (this.loaded.has(v)) return;
    this.loaded.add(v);
    this.error.set(null);
    switch (v) {
      case 'categories':
        this.categoriesApi.list().subscribe({
          next: (all) => this.categories.set(all),
          error: () => this.error.set(this.locale.t('admin.loadError')),
        });
        // Term labels for the defaults; quietly ids when a vocabulary cannot be read.
        for (const name of VOCABULARY_NAMES) {
          this.vocabulariesApi.list(name).subscribe({
            next: (terms) =>
              this.termNames.set({
                ...this.termNames(),
                ...Object.fromEntries(terms.map((t) => [t.id, this.termName(t)])),
              }),
            error: () => undefined,
          });
        }
        break;
      case 'vocabularies':
        this.pickVocabulary(this.vocabulary());
        break;
      case 'people':
        this.peopleApi.list().subscribe({
          next: (all) => this.people.set([...all].sort((a, b) => a.name.localeCompare(b.name))),
          error: () => this.error.set(this.locale.t('admin.loadError')),
        });
        break;
    }
  }
}
