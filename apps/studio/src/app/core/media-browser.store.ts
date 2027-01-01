import { DestroyRef, Injectable, Injector, computed, effect, inject, signal } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { map, type Observable } from 'rxjs';
import { AssetsService } from './assets.service.ts';
import { CategoriesService } from './categories.service.ts';
import { categoryLabel } from './category-tree.ts';
import { ContentLanguage } from './content-language.ts';
import type {
  Asset,
  Category,
  Person,
  Tag,
  VocabularyName,
  VocabularyTerm,
} from './generated/mam.types.ts';
import { LocaleService } from './locale.service.ts';
import { PeopleService } from './people.service.ts';
import { SessionStore } from './session.store.ts';
import { termLabel, VocabulariesService } from './vocabularies.service.ts';
import { WebSocketService } from './websocket.service.ts';

/** Every facet MAM searches by (mam service `FACETS`, EP-28.6), in the order the sidebar shows them. */
export const FACETS = [
  'category',
  'mediaType',
  'state',
  'genre',
  'subject',
  'classification',
  'structure',
  'supply-type',
  'production-group',
  'tag',
  'person',
] as const;
export type Facet = (typeof FACETS)[number];

/** The facets whose values are a vocabulary's terms. */
export const VOCABULARY_FACETS = [
  'genre',
  'subject',
  'classification',
  'structure',
  'supply-type',
  'production-group',
] as const satisfies readonly (Facet & VocabularyName)[];

/** Tier 0 (mam.yaml): the media kinds and the lifecycle states — the values are code-known. */
export const MEDIA_TYPES = ['video', 'audio', 'photo', 'live-event'] as const;
export const ASSET_STATES = [
  'created',
  'processing',
  'ready',
  'approved',
  'expired',
  'rejected',
  'replaced',
  'purged',
] as const;
/** The review queue (EP-24.9): what awaits a verdict — ready, or expired and due re-review. */
export const REVIEW_STATES = ['ready', 'expired'] as const;

/** MAM's cap on one faceted search page (mam.yaml advancedSearch `limit` maximum). */
export const SEARCH_LIMIT = 100;

export type Filters = Partial<Record<Facet, string[]>>;

interface ResultPage {
  items: Asset[];
  nextCursor?: string;
  facets?: Record<string, Record<string, number>>;
}

/**
 * What the Media page is looking at, shared by the sidebar that FILTERS it (the Media panel) and the
 * editor tab that SHOWS it (the results table). One store, so the two can never disagree about the
 * query, and the results survive the panel being closed while the tab stays open.
 *
 * Two kinds of read, chosen by what is asked:
 *
 * - **Browse** — no text, and at most one category and a state set: `GET /assets`, newest first,
 *   paged by cursor over the whole channel. The common case, and the only one that can page.
 * - **Search** — any text or any other facet: MAM's faceted search (`POST /search`, EP-28.6), AND
 *   across facets, OR within one, over the projected effective values. One page of at most
 *   {@link SEARCH_LIMIT}, with per-value counts OVER THAT PAGE (MAM never counts what the caller
 *   may not read) — so a count is shown only when a search supplied it.
 */
@Injectable({ providedIn: 'root' })
export class MediaBrowserStore {
  private readonly assetsApi = inject(AssetsService);
  private readonly categoriesApi = inject(CategoriesService);
  private readonly vocabulariesApi = inject(VocabulariesService);
  private readonly peopleApi = inject(PeopleService);
  private readonly content = inject(ContentLanguage);
  private readonly locale = inject(LocaleService);
  private readonly session = inject(SessionStore);
  private readonly ws = inject(WebSocketService);
  private readonly destroyRef = inject(DestroyRef);
  private readonly injector = inject(Injector);

  // --- what is asked ------------------------------------------------------------------------------
  readonly query = signal('');
  readonly filters = signal<Filters>({});

  // --- what came back -----------------------------------------------------------------------------
  readonly assets = signal<Asset[]>([]);
  readonly cursor = signal<string | undefined>(undefined);
  readonly loading = signal(false);
  readonly error = signal<string | null>(null);
  readonly mode = signal<'browse' | 'search'>('browse');
  /** Facet → value → count over the current search page. Empty while browsing. */
  readonly counts = signal<Record<string, Record<string, number>>>({});

  // --- the values every facet can take, read once (a failed read leaves that facet empty) ---------
  readonly categories = signal<Category[]>([]);
  readonly terms = signal<Partial<Record<VocabularyName, VocabularyTerm[]>>>({});
  readonly tags = signal<Tag[]>([]);
  readonly people = signal<Person[]>([]);

  /** Display names by id — categories, terms and people — in the reader's language. */
  readonly names = computed(() => {
    const locale = this.locale.locale();
    const out: Record<string, string> = {};
    for (const c of this.categories()) out[c.id] = categoryLabel(c, locale);
    for (const list of Object.values(this.terms())) {
      for (const t of list ?? []) out[t.id] = termLabel(t, locale);
    }
    for (const p of this.people()) out[p.id] = p.name;
    return out;
  });

  readonly filtering = computed(() => Object.values(this.filters()).some((v) => v && v.length > 0));
  readonly reviewQueue = computed(() => {
    const states = this.filters().state ?? [];
    return states.length === REVIEW_STATES.length && REVIEW_STATES.every((s) => states.includes(s));
  });
  /** A search page came back full: there may be more matches than it shows. */
  readonly capped = computed(
    () => this.mode() === 'search' && this.assets().length >= SEARCH_LIMIT,
  );

  /**
   * Guards against an out-of-order response overwriting a newer one: typing "foo" fires three
   * reads and they can come back in any order. Cheaper and surer than cancelling in flight.
   */
  private requestId = 0;
  private started = false;

  /**
   * Begin: read the facet values, run the first read, follow the channel live. Idempotent — the
   * panel and the results tab both call it, and whichever comes first starts it.
   */
  start(): void {
    if (this.started) return;
    this.started = true;
    this.loadLookups();
    this.run();

    // The socket queues the pattern if it is not open yet, so starting before it lands loses nothing.
    effect(
      () => {
        const channelId = this.session.channelId();
        if (channelId) {
          void this.ws.subscribe(`atlas.${channelId}.asset.>`);
          // A category added, renamed, moved or deprecated anywhere: the tree re-reads (#260).
          void this.ws.subscribe(`atlas.${channelId}.taxonomy.>`);
        }
      },
      { injector: this.injector },
    );
    this.ws.events$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(({ subject, payload }) => {
      if (subject.split('.')[2] === 'taxonomy') this.loadCategories();
      else this.onAssetEvent(subject, payload);
    });
    // The socket came back after a gap, or is down and this is the polling cadence (EP-09.4):
    // either way what is on screen may be stale and there is no replay — read it again, the tree
    // as well: a category may have been added meanwhile.
    this.ws.resync$.pipe(takeUntilDestroyed(this.destroyRef)).subscribe(() => {
      this.loadCategories();
      this.run();
    });
  }

  setQuery(value: string): void {
    this.query.set(value);
    this.run();
  }

  /** Add or remove one value of a facet (OR within it). */
  toggle(facet: Facet, value: string): void {
    this.filters.update((f) => {
      const current = f[facet] ?? [];
      const next = current.includes(value)
        ? current.filter((v) => v !== value)
        : [...current, value];
      return { ...f, [facet]: next };
    });
    this.run();
  }

  /** The browse tree is single-choice: a category (and everything below it), or none. */
  selectCategory(id: string | undefined): void {
    this.filters.update((f) => ({ ...f, category: id === undefined ? [] : [id] }));
    this.run();
  }

  /** The "Needs review" preset — exactly the review states, or no state filter. */
  toggleReviewQueue(): void {
    const on = this.reviewQueue();
    this.filters.update((f) => ({ ...f, state: on ? [] : [...REVIEW_STATES] }));
    this.run();
  }

  clear(): void {
    this.query.set('');
    this.filters.set({});
    this.run();
  }

  loadMore(): void {
    const after = this.cursor();
    if (after === undefined || this.mode() !== 'browse') return;
    this.read(++this.requestId, this.browseRequest(after), true);
  }

  /** Read what is asked, from scratch. */
  run(): void {
    const id = ++this.requestId;
    const browse = this.browsable();
    this.mode.set(browse ? 'browse' : 'search');
    this.read(id, browse ? this.browseRequest() : this.searchRequest(), false);
  }

  /** Only text-free, single-category, state-only reads can be a paged browse. */
  private browsable(): boolean {
    if (this.query().trim() !== '') return false;
    return Object.entries(this.filters()).every(
      ([facet, values]) =>
        !values ||
        values.length === 0 ||
        facet === 'state' ||
        (facet === 'category' && values.length === 1),
    );
  }

  private browseRequest(cursor?: string): Observable<ResultPage> {
    const f = this.filters();
    const category = f.category?.[0];
    const states = f.state ?? [];
    return this.assetsApi.list({
      // `desc` is the whole reason MAM grew the option: page one ascending is the OLDEST media.
      order: 'desc',
      ...(category ? { categoryId: category, subtree: true } : {}),
      ...(states.length > 0 ? { state: states.join(',') } : {}),
      ...(cursor ? { cursor } : {}),
    });
  }

  private searchRequest(): Observable<ResultPage> {
    const q = this.query().trim();
    const facets = Object.fromEntries(
      Object.entries(this.filters()).filter(([, v]) => v && v.length > 0),
    ) as Record<string, string[]>;
    return this.assetsApi
      .advancedSearch({ ...(q ? { q } : {}), facets, limit: SEARCH_LIMIT })
      .pipe(map((page) => ({ items: page.items, facets: page.facets })));
  }

  private read(id: number, request: Observable<ResultPage>, append: boolean): void {
    this.loading.set(true);
    this.error.set(null);
    request.subscribe({
      next: (page) => {
        if (id !== this.requestId) return; // a newer read has been issued
        this.assets.set(append ? [...this.assets(), ...page.items] : page.items);
        this.cursor.set(page.nextCursor);
        if (!append) this.counts.set(page.facets ?? {});
        this.loading.set(false);
      },
      error: () => {
        if (id !== this.requestId) return;
        // Not the server's message: a failed read is a network problem or a refusal, and an
        // internal error echoed onto the page tells the reader nothing they can act on.
        this.error.set(this.locale.t('mediaPanel.error'));
        this.loading.set(false);
      },
    });
  }

  private loadLookups(): void {
    this.loadCategories();
    this.assetsApi.tags().subscribe({ next: (t) => this.tags.set(t), error: () => undefined });
    this.peopleApi.list().subscribe({
      next: (p) => this.people.set([...p].sort((a, b) => a.name.localeCompare(b.name))),
      error: () => undefined,
    });
    for (const vocabulary of VOCABULARY_FACETS) {
      this.vocabulariesApi.list(vocabulary).subscribe({
        next: (list) => this.terms.update((t) => ({ ...t, [vocabulary]: list })),
        error: () => undefined,
      });
    }
  }

  private loadCategories(): void {
    // The deprecated too: media stay in them, and their titles are in the language they say.
    this.content.follow(this.categoriesApi.list(true)).subscribe({
      next: (tree) => {
        const all = tree.filter((c) => !c.deprecatedAt);
        this.categories.set(all);
        // A chosen category that has gone (deprecated, or moved out of reach) stops filtering.
        const chosen = this.filters().category ?? [];
        const kept = chosen.filter((id) => all.some((c) => c.id === id));
        if (kept.length !== chosen.length) {
          this.filters.update((f) => ({ ...f, category: kept }));
          this.run();
        }
      },
      error: () => undefined,
    });
  }

  private onAssetEvent(subject: string, payload: unknown): void {
    // atlas.<channelId>.asset.<action>
    const action = subject.split('.').pop();
    const envelope = payload as { channelId?: string; payload?: { assetId?: string } };
    const assetId = envelope?.payload?.assetId;
    if (!action || !assetId || envelope.channelId !== this.session.channelId()) return;
    const shown = this.assets().some((a) => a.id === assetId);

    switch (action) {
      case 'created':
        // The event carries core fields, not a record, so insert nothing blind. Browsing newest
        // first, page one is where it belongs; inside a search a new asset has no defined rank.
        if (!shown && this.mode() === 'browse') this.run();
        break;
      case 'updated':
      case 'approved':
      case 'rejected':
      case 'expired':
      case 'ready':
        // The event names changed fields, not values: read the one record and splice it in.
        if (shown) {
          this.assetsApi.get(assetId).subscribe({
            next: (asset) =>
              this.assets.update((list) => list.map((a) => (a.id === assetId ? asset : a))),
            error: () => undefined,
          });
        }
        break;
      case 'deleted':
      case 'replaced':
        if (shown) this.assets.update((list) => list.filter((a) => a.id !== assetId));
        break;
    }
  }
}
