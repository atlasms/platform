// EP-20.4 — the Search panel.
//
// The panel had no spec, and the thing it gets wrong fails QUIETLY: an out-of-order response
// overwriting a newer one. It carries the media panel's request-id guard, so the test is whether
// the guard is actually armed on every path into a search — including Enter, which used to re-run
// the search under the id already in flight and so raced against itself.

import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { AssetsService, type FacetedPage } from '../core/assets.service.ts';
import { CategoriesService } from '../core/categories.service.ts';
import { PeopleService } from '../core/people.service.ts';
import { VocabulariesService } from '../core/vocabularies.service.ts';
import type { Asset } from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { SearchPanel } from './search-panel.ts';
import { channelWritesIn } from '../testing/language.ts';

const asset = (id: string, title = id): Asset => ({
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
});

/** One subject per call — a shared one would deliver every response to every subscriber. */
class FakeAssets {
  searchCalls: string[] = [];
  bodies: { q?: string; facets?: Record<string, string[]> }[] = [];
  searches: Subject<Partial<FacetedPage>>[] = [];

  /** EP-28.6: the panel searches through the faceted endpoint; `q` is what was typed. */
  advancedSearch(body: { q?: string; facets?: Record<string, string[]> }) {
    this.searchCalls.push(body.q ?? '');
    this.bodies.push(body);
    const subject = new Subject<Partial<FacetedPage>>();
    this.searches.push(subject);
    return subject;
  }
}

class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    return key;
  }
}

interface InternalSearchPanel {
  assets: () => Asset[];
  query: () => string;
  loading: () => boolean;
  error: () => string | null;
  onQuery(value: string): void;
  onEnter(): void;
  open(asset: Asset): void;
  toggle(facet: string, value: string): void;
  facetGroups: () => {
    facet: string;
    values: { value: string; count: number; selected: boolean }[];
  }[];
}

function setup() {
  const fake = new FakeAssets();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: AssetsService, useValue: fake },
      { provide: LocaleService, useClass: FakeLocale },
      { provide: CategoriesService, useValue: { list: () => of([]) } },
      { provide: VocabulariesService, useValue: { list: () => of([]) } },
      { provide: PeopleService, useValue: { list: () => of([]) } },
    ],
  });
  const fixture = TestBed.createComponent(SearchPanel);
  return { fixture, component: fixture.componentInstance as unknown as InternalSearchPanel, fake };
}

describe('SearchPanel', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('takes focus when the panel opens — not via autofocus, which a browser honours once per load', async () => {
    const { fixture } = setup();
    document.body.appendChild(fixture.nativeElement as HTMLElement);
    try {
      fixture.detectChanges();
      await fixture.whenStable();
      const input = (fixture.nativeElement as HTMLElement).querySelector('input[type=search]');
      expect(input?.hasAttribute('autofocus')).toBe(false);
      expect(document.activeElement).toBe(input);
    } finally {
      (fixture.nativeElement as HTMLElement).remove();
    }
  });

  it('a slower earlier search cannot overwrite a newer one', () => {
    const { component, fake } = setup();
    component.onQuery('f');
    component.onQuery('foo');

    // "foo" answers first, then the older "f" arrives late.
    fake.searches[1]?.next({ items: [asset('a2', 'Foo')] });
    fake.searches[0]?.next({ items: [asset('a1', 'F')] });

    expect(component.assets().map((a) => a.title)).toEqual(['Foo']);
  });

  it('Enter takes a NEW request id, so it cannot race the search already in flight', () => {
    // Enter used to re-run under the id already issued. Two in-flight requests then shared one id,
    // both passed the staleness check, and whichever answered LAST won — which is exactly the race
    // the id exists to lose. The old response must now be discarded on arrival.
    const { component, fake } = setup();
    component.onQuery('foo');
    component.onEnter();
    expect(fake.searchCalls).toEqual(['foo', 'foo']);

    fake.searches[1]?.next({ items: [asset('fresh', 'Fresh')] });
    fake.searches[0]?.next({ items: [asset('stale', 'Stale')] });

    expect(component.assets().map((a) => a.title)).toEqual(['Fresh']);
  });

  it('clearing the box clears the results instead of searching for nothing', () => {
    const { component, fake } = setup();
    component.onQuery('foo');
    fake.searches[0]?.next({ items: [asset('a1')] });
    expect(component.assets()).toHaveLength(1);

    component.onQuery('   ');
    expect(component.assets()).toEqual([]);
    expect(component.loading()).toBe(false);
    expect(fake.searchCalls).toEqual(['foo']); // whitespace is not a query
  });

  it('a title found is marked with its language (EP-45.11)', () => {
    const { fixture, component, fake } = setup();
    channelWritesIn('fa');
    component.onQuery('foo');
    fake.searches[0]?.next({ items: [asset('a1'), { ...asset('a2'), textLanguage: 'en' }] });
    fixture.detectChanges();
    const rows = (fixture.nativeElement as HTMLElement).querySelectorAll('.list-row .label');
    expect([...rows].map((r) => r.getAttribute('lang'))).toEqual(['fa', 'en']);
  });

  it('EP-28.6: a facet chip filters — AND across facets, OR within; with filters, no query is needed', () => {
    const { component, fake } = setup();
    component.onQuery('foo');
    fake.searches[0]?.next({
      items: [asset('a1')],
      facets: { genre: { 'G-DRAMA': 1 }, subject: { 'S-WAR': 1 } },
    });
    expect(component.facetGroups().map((g) => g.facet)).toEqual(['genre', 'subject']);

    component.toggle('genre', 'G-DRAMA');
    expect(fake.bodies[1]).toEqual({ q: 'foo', facets: { genre: ['G-DRAMA'] }, limit: 100 });
    component.onQuery('');
    expect(fake.bodies[2]).toEqual({ facets: { genre: ['G-DRAMA'] }, limit: 100 });
    // The chosen value stays a chip even when the page no longer counts it.
    fake.searches[2]?.next({ items: [], facets: {} });
    expect(component.facetGroups()[0]?.values).toEqual([
      { value: 'G-DRAMA', count: 0, selected: true },
    ]);
  });

  it('a result opens a real editor tab', () => {
    const { component } = setup();
    component.open(asset('01ABC', 'Clip'));
    expect(TestBed.inject(EditorStore).activeTab()?.resourceId).toBe('01ABC');
  });

  it('a failed search reports without echoing the server back at the user', () => {
    const { component, fake } = setup();
    component.onQuery('foo');
    fake.searches[0]?.error(new Error('ECONNREFUSED postgres://user:pw@host'));

    expect(component.error()).toBe('search.error');
    expect(component.loading()).toBe(false);
  });
});
