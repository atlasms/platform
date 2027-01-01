// The Media page's results tab: a table of what the side bar's filters select. Held here: the
// columns name things (not ids), a row opens the asset, a header sorts what is loaded, and the
// summary says when a search page is capped.

import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { MediaBrowserStore, SEARCH_LIMIT } from '../core/media-browser.store.ts';
import { asset, mediaTestBed, node, term, type MediaFakes } from '../core/media-browser.testing.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { formatDuration, MediaResults } from './media-results.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';

let fakes: MediaFakes;

beforeEach(() => {
  TestBed.resetTestingModule();
  fakes = mediaTestBed((f) => {
    f.vocabularies.terms['genre'] = [term('g1', 'genre', 'Drama')];
  });
});

function mount() {
  const fixture = TestBed.createComponent(MediaResults);
  fixture.detectChanges();
  const root = fixture.nativeElement as HTMLElement;
  const cells = () =>
    [...root.querySelectorAll('tbody tr')].map((tr) =>
      [...tr.querySelectorAll('td')].map((td) => td.textContent!.trim()),
    );
  return { fixture, root, cells };
}

describe('formatDuration', () => {
  it('is m:ss under an hour and h:mm:ss over; nothing for no duration', () => {
    expect(formatDuration(65)).toBe('1:05');
    expect(formatDuration(3725.4)).toBe('1:02:05');
    expect(formatDuration(undefined)).toBe('');
    expect(formatDuration(-1)).toBe('');
  });
});

describe('MediaResults', () => {
  it('a row per asset with its type, state, category and genre by NAME, duration and format', () => {
    const { fixture, cells } = mount();
    fakes.categories.list$.next([node('Sports', '/sports/')]);
    fakes.assets.lists[0]!.next({
      items: [
        asset('a1', 'Final', {
          categoryId: 'Sports',
          genre: 'g1',
          durationSec: 5400,
          fileType: 'mxf',
        }),
      ],
    });
    fixture.detectChanges();
    const [row] = cells();
    // A type with no label anywhere reads as its key — never as a raw locale key (EP-45.7).
    expect(row!.slice(0, 2)).toEqual(['Final', 'video']);
    expect(row![3]).toBe('Sports');
    expect(row![4]).toBe('Drama');
    expect(row![5]).toBe('1:30:00');
    expect(row![6]).toBe('mxf');
  });

  it('a title is in its asset’s language, its category’s or the channel’s; the other cells in none (EP-45.11)', () => {
    const { fixture, root } = mount();
    channelWritesIn('ar');
    fakes.categories.list$.next([
      { ...node('Sports', '/sports/'), defaults: { textLanguage: 'fa' } },
    ]);
    fakes.assets.lists[0]!.next({
      items: [
        asset('a1', 'Endspiel', { categoryId: 'Sports', textLanguage: 'de' }),
        asset('a2', 'فینال', { categoryId: 'Sports' }),
        asset('a3', 'النهائي'),
      ],
    });
    fixture.detectChanges();
    const cell = (n: number, c: string) => `tbody tr:nth-child(${n}) ${c}`;
    expect(
      langsOf(
        root,
        cell(1, '.title'),
        cell(2, '.title'),
        cell(3, '.title'),
        cell(1, '.title + td'),
      ),
    ).toEqual(['de', 'fa', 'ar', null]);
  });

  it('a row opens the asset in its own tab', () => {
    const { fixture, root } = mount();
    fakes.assets.lists[0]!.next({ items: [asset('01ABC', 'Clip')] });
    fixture.detectChanges();
    root.querySelector<HTMLElement>('tbody tr')!.click();
    expect(TestBed.inject(EditorStore).activeTab()?.id).toBe('asset:01ABC');
  });

  it('a header sorts what is loaded: ascending, descending, then MAM’s order again', () => {
    const { fixture, root, cells } = mount();
    fakes.assets.lists[0]!.next({
      items: [
        asset('a', 'Bravo', { durationSec: 10 }),
        asset('b', 'alpha', { durationSec: 300 }),
        asset('c', 'Charlie'),
      ],
    });
    fixture.detectChanges();
    const header = (n: number) => root.querySelectorAll<HTMLButtonElement>('th button')[n]!;
    const titles = () => cells().map((r) => r[0]);
    header(0).click();
    fixture.detectChanges();
    expect(titles()).toEqual(['alpha', 'Bravo', 'Charlie']);
    expect(root.querySelector('th')!.getAttribute('aria-sort')).toBe('ascending');
    header(0).click();
    fixture.detectChanges();
    expect(titles()).toEqual(['Charlie', 'Bravo', 'alpha']);
    header(0).click();
    fixture.detectChanges();
    expect(titles()).toEqual(['Bravo', 'alpha', 'Charlie']);
    // Numbers sort as numbers; no duration sorts first.
    header(5).click();
    fixture.detectChanges();
    expect(titles()).toEqual(['Charlie', 'Bravo', 'alpha']);
    expect(fakes.assets.listCalls).toHaveLength(1); // sorting never re-queries
  });

  it('the summary: a count, "more below" with a cursor, and a capped search page says so', () => {
    const { fixture, root } = mount();
    const summary = () => root.querySelector('.summary')!.textContent!.trim();
    fakes.assets.lists[0]!.next({ items: [asset('a1')], nextCursor: 'a1' });
    fixture.detectChanges();
    expect(summary()).toBe('1 items loaded — more below');
    expect(root.querySelector('button.more')).not.toBeNull();
    TestBed.inject(MediaBrowserStore).setQuery('x');
    fakes.assets.searches[0]!.next({
      items: Array.from({ length: SEARCH_LIMIT }, (_, i) => asset(`s${i}`)),
      facets: {},
    });
    fixture.detectChanges();
    expect(summary()).toBe(`The first ${SEARCH_LIMIT} matches`);
    expect(root.querySelector('button.more')).toBeNull(); // a search page cannot page
  });

  it('an empty channel and a search that found nothing are different messages', () => {
    const { fixture, root } = mount();
    fakes.assets.lists[0]!.next({ items: [] });
    fixture.detectChanges();
    expect(root.textContent).toContain('mediaPanel.emptyChannel');
    TestBed.inject(MediaBrowserStore).setQuery('nothing');
    fakes.assets.searches[0]!.next({ items: [], facets: {} });
    fixture.detectChanges();
    expect(root.textContent).toContain('mediaPanel.noResults');
  });
});
