// EP-20.1 — the Media panel against real MAM reads.
//
// The panel replaced a hard-coded stand-in list. What is worth testing is not that it renders, but
// the three things that fail QUIETLY: a stale search response overwriting a newer one, "Recent"
// silently becoming "oldest", and an empty channel being indistinguishable from a failed search.

import { describe, expect, it, beforeEach } from 'vitest';
import { TestBed } from '@angular/core/testing';
import { Subject } from 'rxjs';
import { AssetsService, type ListOptions, type Page } from '../core/assets.service.ts';
import type { Asset, Category, Tag } from '../core/generated/mam.types.ts';
import { CategoriesService } from '../core/categories.service.ts';
import { LocaleService } from '../core/locale.service.ts';
import { WebSocketService } from '../core/websocket.service.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { MediaPanel } from './media-panel.ts';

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

/**
 * A stand-in AssetsService whose responses the test resolves by hand, in whatever order it likes.
 *
 * ONE SUBJECT PER CALL, which matters: a shared subject would deliver every response to every
 * subscriber, so the newest request would receive the older request's answer as well and the test
 * would "fail" against a perfectly correct implementation. Real HTTP hands each call its own
 * observable, and the fake has to do the same or it is testing itself.
 */
class FakeAssets {
  listCalls: ListOptions[] = [];
  searchCalls: string[] = [];
  lists: Subject<Page<Asset>>[] = [];
  searches: Subject<Page<Asset>>[] = [];
  tags$ = new Subject<Tag[]>();

  list(options: ListOptions = {}) {
    this.listCalls.push(options);
    const subject = new Subject<Page<Asset>>();
    this.lists.push(subject);
    return subject;
  }
  search(q: string) {
    this.searchCalls.push(q);
    const subject = new Subject<Page<Asset>>();
    this.searches.push(subject);
    return subject;
  }
  tags() {
    return this.tags$;
  }

  /** The most recent list response channel — what most tests want. */
  get list$() {
    return this.lists[this.lists.length - 1] as Subject<Page<Asset>>;
  }
}

/** The channel's category tree, answered by hand like the asset reads (#260). */
class FakeCategories {
  list$ = new Subject<Category[]>();
  list() {
    return this.list$;
  }
}

const node = (id: string, path: string, parentId?: string): Category => ({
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

/** The English strings for the keys this panel uses — enough to assert on text, not keys. */
class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    const translations: Record<string, string> = {
      'mediaPanel.recent': 'Recent',
      'mediaPanel.results': 'Results',
      'mediaPanel.inCategory': 'In',
    };
    return translations[key] ?? key;
  }
}

function panel() {
  const fake = new FakeAssets();
  const categories = new FakeCategories();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: AssetsService, useValue: fake },
      { provide: CategoriesService, useValue: categories },
      { provide: LocaleService, useClass: FakeLocale },
    ],
  });
  const fixture = TestBed.createComponent(MediaPanel);
  return {
    fixture,
    component: fixture.componentInstance as unknown as InternalPanel,
    fake,
    categories,
  };
}

/** The panel's protected surface, which the test drives directly rather than through the DOM. */
interface InternalPanel {
  assets: () => Asset[];
  tags: () => Tag[];
  query: () => string;
  error: () => string | null;
  cursor: () => string | undefined;
  heading: () => string;
  onQuery(value: string): void;
  toggleTag(tag: Tag): void;
  loadMore(): void;
  open(asset: Asset): void;
  rows: () => { category: Category; level: number }[];
  toggle(id: string): void;
  select(category: Category | undefined): void;
  toggleQueue(): void;
}

describe('MediaPanel', () => {
  let harness: ReturnType<typeof panel>;
  beforeEach(() => {
    harness = panel();
  });

  it('asks for RECENT — newest first — not whatever order the store defaults to', () => {
    // Page one of an ascending list is the OLDEST assets in the channel, so a client-side sort
    // cannot produce "Recent". MAM grew `order: desc` precisely for this.
    const { fake, component } = harness;
    expect(fake.listCalls[0]).toEqual({ order: 'desc' });
    expect(component.heading()).toBe('Recent');
  });

  it('the review queue lists what awaits a verdict — ready, or expired and due re-review — newest first', () => {
    const { fake, component, fixture } = harness;
    component.toggleQueue();
    expect(fake.listCalls.at(-1)).toEqual({ order: 'desc', state: 'ready,expired' });
    expect(component.heading()).toBe('mediaPanel.needsReview');
    fake.lists.at(-1)?.next({ items: [{ ...asset('a1', 'Waiting'), state: 'expired' } as Asset] });
    fixture.detectChanges();
    const badge = (fixture.nativeElement as HTMLElement).querySelector('.items .state');
    expect(badge?.getAttribute('data-tone')).toBe('warning');
    // Paging stays in the queue; turning it off is the whole channel again.
    component.toggleQueue();
    expect(fake.listCalls.at(-1)).toEqual({ order: 'desc' });
  });

  it('renders the page it is given and keeps the cursor', () => {
    const { fake, component } = harness;
    fake.lists[0]?.next({ items: [asset('a1', 'Newest'), asset('a2')], nextCursor: 'a2' });

    expect(component.assets().map((a) => a.title)).toEqual(['Newest', 'a2']);
    expect(component.cursor()).toBe('a2');
  });

  it('DANGER: a stale search response cannot overwrite a newer one', () => {
    // Typing "foo" fires a request per keystroke and they can return in any order. Without the
    // guard, the results for "f" land after the results for "foo" and the list shows one thing
    // while the search box says another — a bug that only appears on a slow connection.
    const { fake, component } = harness;
    fake.lists[0]?.next({ items: [asset('recent')] });

    component.onQuery('f');
    component.onQuery('foo');
    expect(fake.searchCalls).toEqual(['f', 'foo']);

    // The NEWER request answers first, then the older one arrives late — which is exactly the
    // ordering a slow connection produces and the one the guard exists for.
    fake.searches[1]?.next({ items: [asset('foo-hit', 'Foo result')] });
    fake.searches[0]?.next({ items: [asset('f-hit', 'Stale result')] });

    expect(component.assets().map((a) => a.title)).toEqual(['Foo result']);
  });

  it('clearing the box goes back to recent rather than searching for nothing', () => {
    // An empty `q` is a 422 at MAM — a search box that submits empty must not become an
    // unpaginated dump of the channel — so the panel must not send one.
    const { fake, component } = harness;
    component.onQuery('clip');
    component.onQuery('   ');

    expect(fake.searchCalls).toEqual(['clip']);
    expect(fake.listCalls.length).toBe(2);
    expect(fake.listCalls[1]).toEqual({ order: 'desc' });
  });

  it('a tag chip filters, and clicking it again clears the filter', () => {
    const { fake, component } = harness;
    const tag: Tag = { id: 't1', label: 'Football', normalized: 'football' } as Tag;

    component.toggleTag(tag);
    expect(fake.searchCalls).toEqual(['Football']);
    expect(component.query()).toBe('Football');

    component.toggleTag(tag);
    expect(component.query()).toBe('');
    expect(fake.listCalls.length).toBe(2);
  });

  it('load more APPENDS rather than replacing, and passes the cursor', () => {
    const { fake, component } = harness;
    fake.lists[0]?.next({ items: [asset('a1')], nextCursor: 'a1' });

    component.loadMore();
    expect(fake.listCalls[1]).toEqual({ order: 'desc', cursor: 'a1' });

    fake.lists[1]?.next({ items: [asset('a2')] });
    expect(component.assets().map((a) => a.id)).toEqual(['a1', 'a2']);
    expect(component.cursor()).toBeUndefined();
  });

  it('a failed read shows a message rather than an empty list pretending to be an empty channel', () => {
    const { fake, component } = harness;
    fake.lists[0]?.error(new Error('network'));

    expect(component.error()).toBe('Could not load media.');
  });

  it('a failing tag list does not break the panel', () => {
    // The filters simply do not appear. Losing the tag cloud is not worth an error banner over the
    // catalogue the user actually came for.
    const { fake, component } = harness;
    fake.tags$.error(new Error('nope'));
    fake.lists[0]?.next({ items: [asset('a1')] });

    expect(component.tags()).toEqual([]);
    expect(component.error()).toBeNull();
    expect(component.assets().length).toBe(1);
  });

  it('#260 the browse tree: expand to see children; choosing one lists it AND everything below it', () => {
    const { fake, component, categories } = harness;
    const sports = node('Sports', '/sports/');
    const football = node('Football', '/sports/football/', 'Sports');
    categories.list$.next([node('News', '/news/'), sports, football]);
    expect(component.rows().map((r) => r.category.id)).toEqual(['News', 'Sports']);
    component.toggle('Sports');
    expect(component.rows().map((r) => [r.category.id, r.level])).toEqual([
      ['News', 0],
      ['Sports', 0],
      ['Football', 1],
    ]);

    component.select(sports);
    expect(fake.listCalls.at(-1)).toEqual({ order: 'desc', categoryId: 'Sports', subtree: true });
    expect(component.heading()).toBe('In Sports');
    // More of the same subtree, not of the whole channel.
    fake.list$.next({ items: [asset('a1')], nextCursor: 'a1' });
    component.loadMore();
    expect(fake.listCalls.at(-1)).toEqual({
      order: 'desc',
      categoryId: 'Sports',
      subtree: true,
      cursor: 'a1',
    });
    component.select(undefined);
    expect(fake.listCalls.at(-1)).toEqual({ order: 'desc' });
  });

  it('opening an asset adds a tab identified by the contract-required id', () => {
    const { component } = harness;
    const editors = TestBed.inject(EditorStore);
    const openTabs = () => editors.groups().flatMap((g) => g.tabs);
    const before = openTabs().length;

    component.open(asset('01ABC', 'Clip'));
    expect(editors.activeTab()?.resourceId).toBe('01ABC');
    expect(openTabs().length).toBe(before + 1);
  });

  it('a re-sync refetches what is ON SCREEN — the recent list, or the active search (EP-09.4)', () => {
    // The socket came back after a gap, or is down and this is the polling cadence: either way
    // there is no replay, so the panel asks again for exactly what it is showing.
    const { fake, component } = harness;
    const ws = TestBed.inject(WebSocketService);
    fake.lists[0]?.next({ items: [asset('recent')] });

    ws.resync$.next('reconnected');
    expect(fake.listCalls).toHaveLength(2);
    expect(fake.searchCalls).toEqual([]);

    component.onQuery('foo');
    ws.resync$.next('poll');
    expect(fake.searchCalls).toEqual(['foo', 'foo']);
    expect(fake.listCalls).toHaveLength(2); // a search on screen is not replaced by "recent"
  });
});

// --- a new asset, metadata only (Studio coverage, 2026-11-30) ----------------------------------

describe('MediaPanel — new asset', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('asset:write offers it, creates in the selected category, and opens the new asset', async () => {
    const { SessionStore } = await import('../core/session.store.ts');
    const { of } = await import('rxjs');
    const p = panel();
    const created: unknown[] = [];
    Object.assign(p.fake, {
      create: (input: unknown) => (
        created.push(input),
        of({ id: '01K00000000000000000000NEW', title: 'Interview raw' })
      ),
    });
    TestBed.inject(SessionStore).signIn({
      userId: 'u1',
      channelId: 'ch12',
      policy: {
        subjectId: 'u1',
        permVersion: 1,
        rules: [
          { id: 'r', permissions: ['asset:read', 'asset:write'], scope: { channelIds: ['ch12'] } },
        ],
      },
    });
    p.fixture.detectChanges();
    const root = p.fixture.nativeElement as HTMLElement;
    expect(root.querySelector('details.new-asset')).not.toBeNull();
    const c = p.component as unknown as {
      newTitle: { set(v: string): void };
      newFileType: { set(v: string): void };
      newMediaType: { set(v: string): void };
      create(): void;
    };
    c.newTitle.set(' Interview raw ');
    c.newFileType.set('mxf');
    c.newMediaType.set('audio');
    c.create();
    expect(created).toEqual([{ title: 'Interview raw', mediaType: 'audio', fileType: 'mxf' }]);
    const tabs = TestBed.inject(EditorStore)
      .layout()
      .groups.flatMap((g) => g.tabs);
    expect(tabs.map((t) => t.id)).toContain('asset:01K00000000000000000000NEW');
  });

  it('a reader is not offered it', async () => {
    const { SessionStore } = await import('../core/session.store.ts');
    const p = panel();
    TestBed.inject(SessionStore).signIn({
      userId: 'u1',
      channelId: 'ch12',
      policy: {
        subjectId: 'u1',
        permVersion: 1,
        rules: [{ id: 'r', permissions: ['asset:read'] }],
      },
    });
    p.fixture.detectChanges();
    expect((p.fixture.nativeElement as HTMLElement).querySelector('details.new-asset')).toBeNull();
  });
});
