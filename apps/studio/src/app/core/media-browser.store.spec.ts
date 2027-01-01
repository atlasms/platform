// The Media page's state (MediaBrowserStore): which read a filter set becomes, and the things that
// fail QUIETLY — a stale response overwriting a newer one, "Recent" silently becoming "oldest", a
// live event leaving a stale row, a re-sync refetching the wrong thing.

import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { MediaBrowserStore, SEARCH_LIMIT } from './media-browser.store.ts';
import { asset, mediaTestBed, node, term, type MediaFakes } from './media-browser.testing.ts';
import { SessionStore } from './session.store.ts';
import { WebSocketService } from './websocket.service.ts';
import { ContentLanguage } from './content-language.ts';
import type { Category } from './generated/mam.types.ts';

let fakes: MediaFakes;
let store: MediaBrowserStore;

beforeEach(() => {
  TestBed.resetTestingModule();
  fakes = mediaTestBed((f) => {
    f.vocabularies.terms['genre'] = [term('g1', 'genre', 'Drama')];
    f.people.people = [{ id: 'p2', name: 'Zed' } as never, { id: 'p1', name: 'Ann' } as never];
  });
  store = TestBed.inject(MediaBrowserStore);
  store.start();
});

describe('MediaBrowserStore — which read', () => {
  it('starts on RECENT — newest first — and starting twice reads once', () => {
    // Page one of an ascending list is the OLDEST media; MAM grew `order: desc` for this.
    store.start();
    expect(fakes.assets.listCalls).toEqual([{ order: 'desc' }]);
    expect(store.mode()).toBe('browse');
  });

  it('a page is shown with its cursor; load more APPENDS and passes it', () => {
    fakes.assets.lists[0]!.next({ items: [asset('a1', 'Newest')], nextCursor: 'a1' });
    expect(store.assets().map((a) => a.title)).toEqual(['Newest']);
    store.loadMore();
    expect(fakes.assets.listCalls[1]).toEqual({ order: 'desc', cursor: 'a1' });
    fakes.assets.lists[1]!.next({ items: [asset('a2')] });
    expect(store.assets().map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(store.cursor()).toBeUndefined();
  });

  it('one category and the review queue still BROWSE — paged, over the whole subtree', () => {
    store.selectCategory('Sports');
    expect(fakes.assets.listCalls.at(-1)).toEqual({
      order: 'desc',
      categoryId: 'Sports',
      subtree: true,
    });
    store.toggleReviewQueue();
    expect(store.reviewQueue()).toBe(true);
    expect(fakes.assets.listCalls.at(-1)).toEqual({
      order: 'desc',
      categoryId: 'Sports',
      subtree: true,
      state: 'ready,expired',
    });
    store.toggleReviewQueue();
    store.selectCategory(undefined);
    expect(fakes.assets.listCalls.at(-1)).toEqual({ order: 'desc' });
    expect(fakes.assets.searchCalls).toEqual([]);
  });

  it('text or any other facet SEARCHES — AND across facets, OR within one, at most a page', () => {
    store.selectCategory('Sports');
    store.toggle('genre', 'g1');
    store.toggle('genre', 'g2');
    store.toggle('tag', 'football');
    expect(store.mode()).toBe('search');
    expect(fakes.assets.searchCalls.at(-1)).toEqual({
      facets: { category: ['Sports'], genre: ['g1', 'g2'], tag: ['football'] },
      limit: SEARCH_LIMIT,
    });
    store.setQuery('  final ');
    expect(fakes.assets.searchCalls.at(-1)).toMatchObject({ q: 'final' });
    // Unchecking back to nothing but a category is a browse again — paged, not capped.
    store.setQuery('');
    store.toggle('genre', 'g1');
    store.toggle('genre', 'g2');
    store.toggle('tag', 'football');
    expect(store.mode()).toBe('browse');
    expect(fakes.assets.listCalls.at(-1)).toMatchObject({ categoryId: 'Sports' });
  });

  it('a search carries per-value counts; a full page says it is capped; browsing shows none', () => {
    store.toggle('mediaType', 'video');
    fakes.assets.searches[0]!.next({
      items: Array.from({ length: SEARCH_LIMIT }, (_, i) => asset(`a${i}`)),
      facets: { genre: { g1: 4 } },
    });
    expect(store.counts()).toEqual({ genre: { g1: 4 } });
    expect(store.capped()).toBe(true);
    store.clear();
    fakes.assets.lists.at(-1)!.next({ items: [asset('b')] });
    expect(store.counts()).toEqual({});
    expect(store.capped()).toBe(false);
  });

  it('DANGER: a stale response cannot overwrite a newer one', () => {
    // Typing fires a read per keystroke and they return in any order. Without the guard the
    // results for "f" land after those for "foo", and the table shows one thing while the box
    // says another — a bug that only appears on a slow connection.
    store.setQuery('f');
    store.setQuery('foo');
    fakes.assets.searches[1]!.next({ items: [asset('foo-hit', 'Foo result')], facets: {} });
    fakes.assets.searches[0]!.next({ items: [asset('f-hit', 'Stale')], facets: {} });
    expect(store.assets().map((a) => a.title)).toEqual(['Foo result']);
  });

  it('a failed read is an error, not an empty list pretending to be an empty channel', () => {
    fakes.assets.lists[0]!.error(new Error('network'));
    expect(store.error()).toBe('mediaPanel.error');
    expect(store.loading()).toBe(false);
  });
});

describe('MediaBrowserStore — the facet values', () => {
  it('reads every facet source; one failing leaves only that facet empty', () => {
    fakes.assets.tags$.error(new Error('nope'));
    fakes.categories.list$.next([node('News', '/news/')]);
    fakes.assets.lists[0]!.next({ items: [asset('a1')] });
    expect(store.tags()).toEqual([]);
    expect(store.error()).toBeNull();
    expect(store.terms()['genre']!.map((t) => t.id)).toEqual(['g1']);
    expect(store.people().map((p) => p.name)).toEqual(['Ann', 'Zed']);
    expect(store.names()).toMatchObject({ News: 'News', g1: 'Drama', p1: 'Ann' });
  });

  it('one reading of the tree serves the filters and the titles’ language, a deprecated category’s too (EP-45.11)', () => {
    const says = (key: string, over: Partial<Category>) => ({ ...node(key, `/${key}/`), ...over });
    fakes.categories.list$.next([
      says('News', { defaults: { textLanguage: 'fa' } }),
      says('Old', { defaults: { textLanguage: 'de' }, deprecatedAt: '2026-10-01T00:00:00.000Z' }),
    ]);
    expect(store.categories().map((c) => c.id)).toEqual(['News']);
    const content = TestBed.inject(ContentLanguage);
    expect(content.of(asset('a', 'A', { categoryId: 'News' }))).toBe('fa');
    expect(content.of(asset('b', 'B', { categoryId: 'Old' }))).toBe('de');
    content.need(asset('c', 'C', { categoryId: 'Nowhere' }));
    expect([fakes.categories.calls, fakes.categories.deprecated]).toEqual([1, true]);
  });

  it('a chosen category that disappears stops filtering, and the read follows', () => {
    store.selectCategory('Gone');
    fakes.categories.list$.next([node('News', '/news/')]);
    expect(store.filters().category).toEqual([]);
    expect(fakes.assets.listCalls.at(-1)).toEqual({ order: 'desc' });
  });
});

describe('MediaBrowserStore — live', () => {
  const event = (action: string, assetId: string) => ({
    subject: `atlas.ch12.asset.${action}`,
    payload: { type: `asset.${action}`, channelId: 'ch12', payload: { assetId } },
  });

  beforeEach(() => {
    TestBed.inject(SessionStore).signIn({
      userId: 'u1',
      channelId: 'ch12',
      policy: { subjectId: 'u1', permVersion: 1, rules: [] },
    });
    fakes.assets.lists[0]!.next({ items: [asset('a1', 'Old title'), asset('a2')] });
  });

  it('an update re-reads the one row and splices it in; a delete removes it', () => {
    const ws = TestBed.inject(WebSocketService) as unknown as {
      events$: { next(e: unknown): void };
    };
    ws.events$.next(event('updated', 'a1'));
    fakes.assets.gets[0]!.next(asset('a1', 'New title'));
    expect(store.assets().map((a) => a.title)).toEqual(['New title', 'a2']);
    ws.events$.next(event('deleted', 'a2'));
    expect(store.assets().map((a) => a.id)).toEqual(['a1']);
  });

  it('a new asset re-reads page one while browsing, and leaves a search alone', () => {
    const ws = TestBed.inject(WebSocketService) as unknown as {
      events$: { next(e: unknown): void };
    };
    ws.events$.next(event('created', 'a9'));
    expect(fakes.assets.listCalls).toHaveLength(2);
    store.setQuery('clip');
    ws.events$.next(event('created', 'a10'));
    expect(fakes.assets.listCalls).toHaveLength(2);
  });

  it('a re-sync reads again exactly what is on screen (EP-09.4)', () => {
    const ws = TestBed.inject(WebSocketService);
    ws.resync$.next('reconnected');
    expect(fakes.assets.listCalls).toHaveLength(2);
    store.setQuery('foo');
    ws.resync$.next('poll');
    expect(fakes.assets.searchCalls.map((c) => c.q)).toEqual(['foo', 'foo']);
    expect(fakes.assets.listCalls).toHaveLength(2);
  });

  it('a re-sync reads the categories again too: one may have come meanwhile (EP-45.10)', () => {
    fakes.categories.list$.next([node('News', '/news/')]);
    TestBed.inject(WebSocketService).resync$.next('resumed');
    fakes.categories.list$.next([node('News', '/news/'), node('Sport', '/sport/')]);
    expect(fakes.categories.calls).toBe(2);
  });
});
