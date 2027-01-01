// Test doubles for the Media page — the store, the Media panel and the results tab share them.
// Not a spec: imported only by specs.

import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { AssetsService, type FacetedPage, type ListOptions, type Page } from './assets.service.ts';
import { CategoriesService } from './categories.service.ts';
import type { Asset, Category, Person, Tag, VocabularyTerm } from './generated/mam.types.ts';
import { LocaleService } from './locale.service.ts';
import { PeopleService } from './people.service.ts';
import { VocabulariesService } from './vocabularies.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';

export const asset = (id: string, title = id, extra: Partial<Asset> = {}): Asset => ({
  id,
  channelId: 'ch12',
  title,
  mediaType: 'video',
  fileType: 'mxf',
  state: 'ready',
  version: 1,
  hasRenditions: true,
  createdBy: 'u1',
  createdAt: '2026-08-17T08:00:00.000Z',
  updatedAt: '2026-08-17T08:00:00.000Z',
  ...extra,
});

export const node = (id: string, path: string, parentId?: string): Category => ({
  id,
  channelId: 'ch12',
  key: path.split('/').filter(Boolean).at(-1)!,
  path,
  depth: path.split('/').filter(Boolean).length,
  labels: { en: id },
  sortOrder: 0,
  mediaAddable: true,
  version: 1,
  createdBy: 'u1',
  createdAt: '2026-10-09T00:00:00.000Z',
  updatedAt: '2026-10-09T00:00:00.000Z',
  ...(parentId ? { parentId } : {}),
});

export const term = (id: string, vocabulary: string, en: string): VocabularyTerm =>
  ({
    id,
    vocabulary,
    channelId: 'ch12',
    key: en.toLowerCase(),
    labels: { en },
    sortOrder: 0,
    version: 1,
    createdBy: 'u1',
    createdAt: 'x',
    updatedAt: 'x',
  }) as VocabularyTerm;

/**
 * MAM reads answered by hand, in whatever order the test likes. ONE SUBJECT PER CALL: real HTTP
 * hands each call its own observable, and a shared one would deliver an older answer to a newer
 * subscriber — the fake would then be testing itself.
 */
export class FakeAssets {
  listCalls: ListOptions[] = [];
  searchCalls: { q?: string; facets?: Record<string, string[]>; limit?: number }[] = [];
  lists: Subject<Page<Asset>>[] = [];
  searches: Subject<FacetedPage>[] = [];
  gets: Subject<Asset>[] = [];
  tags$ = new Subject<Tag[]>();
  created: unknown[] = [];

  list(options: ListOptions = {}) {
    this.listCalls.push(options);
    const s = new Subject<Page<Asset>>();
    this.lists.push(s);
    return s;
  }
  advancedSearch(body: { q?: string; facets?: Record<string, string[]>; limit?: number }) {
    this.searchCalls.push(body);
    const s = new Subject<FacetedPage>();
    this.searches.push(s);
    return s;
  }
  get() {
    const s = new Subject<Asset>();
    this.gets.push(s);
    return s;
  }
  tags() {
    return this.tags$;
  }
  create(input: unknown) {
    this.created.push(input);
    return of(asset('01K00000000000000000000NEW', 'Interview raw'));
  }
}

export class FakeCategories {
  list$ = new Subject<Category[]>();
  calls = 0;
  /** Whether the last reading asked for the deprecated too. */
  deprecated = false;
  list(deprecated = false) {
    this.calls++;
    this.deprecated = deprecated;
    return this.list$;
  }
}

export class FakeVocabularies {
  terms: Record<string, VocabularyTerm[]> = {};
  list(vocabulary: string) {
    return of(this.terms[vocabulary] ?? []);
  }
}

export class FakePeople {
  people: Person[] = [];
  list() {
    return of(this.people);
  }
}

/** Keys come back as themselves, except the few a test asserts on as text. */
export class FakeLocale {
  locale = () => 'en-US';
  direction = () => 'ltr';
  loading = () => false;
  t(key: string): string {
    const text: Record<string, string> = {
      'mediaBrowser.shown': '{n} items',
      'mediaBrowser.shownMore': '{n} items loaded — more below',
      'mediaBrowser.capped': 'The first {limit} matches',
      'mediaBrowser.showAll': 'Show all ({n})',
    };
    return text[key] ?? key;
  }
}

export function mediaTestBed(setup: (fakes: MediaFakes) => void = () => undefined): MediaFakes {
  const fakes: MediaFakes = {
    assets: new FakeAssets(),
    categories: new FakeCategories(),
    vocabularies: new FakeVocabularies(),
    people: new FakePeople(),
  };
  setup(fakes);
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: AssetsService, useValue: fakes.assets },
      { provide: CategoriesService, useValue: fakes.categories },
      { provide: VocabulariesService, useValue: fakes.vocabularies },
      { provide: PeopleService, useValue: fakes.people },
      { provide: LocaleService, useClass: FakeLocale },
    ],
  });
  return fakes;
}

export interface MediaFakes {
  assets: FakeAssets;
  categories: FakeCategories;
  vocabularies: FakeVocabularies;
  people: FakePeople;
}
