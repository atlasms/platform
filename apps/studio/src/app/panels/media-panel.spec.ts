// The Media panel — the side bar of the Media page. It FILTERS; the results are an editor tab.
// What is worth holding: opening it opens the results tab; every facet offers ALL its values (not
// just the ones on the current page); a choice reaches the store; and "New asset" is offered by
// permission and creates where the reader is browsing.

import { TestBed } from '@angular/core/testing';
import { beforeEach, describe, expect, it } from 'vitest';
import { MediaBrowserStore } from '../core/media-browser.store.ts';
import { asset, mediaTestBed, node, term, type MediaFakes } from '../core/media-browser.testing.ts';
import { SessionStore } from '../core/session.store.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { FACET_PREVIEW, MediaPanel } from './media-panel.ts';

interface Group {
  facet: string;
  values: { value: string; label: string; count?: number; selected: boolean }[];
  shown: { value: string }[];
  chosen: number;
}
interface InternalPanel {
  groups: () => Group[];
  rows: () => { category: { id: string }; level: number }[];
  toggleNode(id: string): void;
  chooseCategory(c: unknown): void;
  toggleAll(facet: string): void;
}

let fakes: MediaFakes;

function mount() {
  const fixture = TestBed.createComponent(MediaPanel);
  fixture.detectChanges();
  return { fixture, panel: fixture.componentInstance as unknown as InternalPanel };
}

const group = (p: InternalPanel, facet: string) => p.groups().find((g) => g.facet === facet)!;

beforeEach(() => {
  TestBed.resetTestingModule();
  fakes = mediaTestBed((f) => {
    f.vocabularies.terms['genre'] = Array.from({ length: 10 }, (_, i) =>
      term(`g${i}`, 'genre', `Genre ${i}`),
    );
    f.people.people = [{ id: 'p1', name: 'Ann' } as never];
  });
});

describe('MediaPanel', () => {
  it('opening the Media page opens the results as an editor tab, once', () => {
    mount();
    mount();
    const tabs = TestBed.inject(EditorStore)
      .layout()
      .groups.flatMap((g) => g.tabs);
    expect(tabs.filter((t) => t.id === 'media:results')).toHaveLength(1);
    expect(TestBed.inject(EditorStore).activeTab()?.id).toBe('media:results');
  });

  it('the side bar lists no media — only filters', () => {
    const { fixture } = mount();
    fakes.assets.lists[0]!.next({ items: [asset('a1', 'A title nobody should see here')] });
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).textContent).not.toContain('A title nobody');
  });

  it('every facet offers ALL its values — not just those on the current page', () => {
    const { fixture, panel } = mount();
    fakes.assets.tags$.next([{ id: 't1', label: 'football' } as never]);
    fixture.detectChanges();
    expect(panel.groups().map((g) => g.facet)).toEqual([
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
    ]);
    expect(group(panel, 'mediaType').values.map((v) => v.value)).toEqual([
      'video',
      'audio',
      'photo',
      'live-event',
    ]);
    expect(group(panel, 'state').values).toHaveLength(8);
    expect(group(panel, 'genre').values).toHaveLength(10);
    expect(group(panel, 'genre').values[0]!.label).toBe('Genre 0');
    expect(group(panel, 'tag').values.map((v) => v.value)).toEqual(['football']);
    expect(group(panel, 'person').values.map((v) => v.label)).toEqual(['Ann']);
  });

  it('a long facet previews its first values; a chosen one stays visible; Show all shows the rest', () => {
    const { panel } = mount();
    expect(group(panel, 'genre').shown).toHaveLength(FACET_PREVIEW);
    TestBed.inject(MediaBrowserStore).toggle('genre', 'g9');
    expect(group(panel, 'genre').shown[0]!.value).toBe('g9');
    expect(group(panel, 'genre').chosen).toBe(1);
    panel.toggleAll('genre');
    expect(group(panel, 'genre').shown).toHaveLength(10);
  });

  it('a checkbox filters through the store, and counts from a search land beside their values', () => {
    const { fixture, panel } = mount();
    const box = (fixture.nativeElement as HTMLElement).querySelector<HTMLInputElement>(
      'details.facet input[type=checkbox]',
    )!;
    box.click(); // the first value of the first facet: media type "video"
    expect(fakes.assets.searchCalls.at(-1)).toMatchObject({ facets: { mediaType: ['video'] } });
    fakes.assets.searches.at(-1)!.next({ items: [], facets: { genre: { g3: 7 } } });
    expect(group(panel, 'genre').values.find((v) => v.value === 'g3')!.count).toBe(7);
    expect(group(panel, 'genre').values.find((v) => v.value === 'g4')!.count).toBeUndefined();
  });

  it('#260 the category tree: expand to see children; choose one, and again to clear it', () => {
    const { panel } = mount();
    const sports = node('Sports', '/sports/');
    fakes.categories.list$.next([
      node('News', '/news/'),
      sports,
      node('Football', '/sports/football/', 'Sports'),
    ]);
    expect(panel.rows().map((r) => r.category.id)).toEqual(['News', 'Sports']);
    panel.toggleNode('Sports');
    expect(panel.rows().map((r) => [r.category.id, r.level])).toEqual([
      ['News', 0],
      ['Sports', 0],
      ['Football', 1],
    ]);
    panel.chooseCategory(sports);
    expect(fakes.assets.listCalls.at(-1)).toEqual({
      order: 'desc',
      categoryId: 'Sports',
      subtree: true,
    });
    panel.chooseCategory(sports);
    expect(fakes.assets.listCalls.at(-1)).toEqual({ order: 'desc' });
  });
});

describe('MediaPanel — new asset', () => {
  const signIn = (permissions: string[]) =>
    TestBed.inject(SessionStore).signIn({
      userId: 'u1',
      channelId: 'ch12',
      policy: {
        subjectId: 'u1',
        permVersion: 1,
        rules: [{ id: 'r', permissions, scope: { channelIds: ['ch12'] } }],
      },
    });

  it('asset:write offers it, creates in the chosen category, and opens the new asset', () => {
    const { fixture, panel } = mount();
    signIn(['asset:read', 'asset:write']);
    fakes.categories.list$.next([node('Sports', '/sports/')]);
    panel.chooseCategory(node('Sports', '/sports/'));
    fixture.detectChanges();
    expect(
      (fixture.nativeElement as HTMLElement).querySelector('details.new-asset'),
    ).not.toBeNull();
    const c = panel as unknown as {
      newTitle: { set(v: string): void };
      newFileType: { set(v: string): void };
      newMediaType: { set(v: string): void };
      create(): void;
    };
    c.newTitle.set(' Interview raw ');
    c.newFileType.set('mxf');
    c.newMediaType.set('audio');
    c.create();
    expect(fakes.assets.created).toEqual([
      { title: 'Interview raw', mediaType: 'audio', fileType: 'mxf', categoryId: 'Sports' },
    ]);
    expect(TestBed.inject(EditorStore).activeTab()?.id).toBe('asset:01K00000000000000000000NEW');
  });

  it('a reader is not offered it', () => {
    const { fixture } = mount();
    signIn(['asset:read']);
    fixture.detectChanges();
    expect((fixture.nativeElement as HTMLElement).querySelector('details.new-asset')).toBeNull();
  });
});
