// The People & Taxonomy panel (Studio coverage, 2026-11-30): MAM's classification READ by those
// who use it — categories, vocabularies, people. Since #768 a tree whose leaves open the same
// collection tabs as Admin's Catalogue, read-only to whoever may not administer them.

import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { CategoriesService } from '../core/categories.service.ts';
import type { Category, Person, VocabularyTerm } from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PeopleService } from '../core/people.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { VocabulariesService } from '../core/vocabularies.service.ts';
import { CategoriesCollection } from '../editors/collection/admin/categories-collection.ts';
import { EditorStore } from '../workbench/editor.store.ts';
import { TaxonomyPanel } from './taxonomy-panel.ts';

class FakeLocale {
  locale = () => 'en';
  loading = () => false;
  t(key: string): string {
    return key;
  }
}

const category = (over: Partial<Category>): Category =>
  ({
    id: 'c1',
    channelId: 'ch12',
    key: 'sports',
    labels: { en: 'Sports', fa: 'ورزش' },
    path: '/sports/',
    depth: 0,
    sortOrder: 0,
    mediaAddable: true,
    version: 1,
    createdBy: 'u1',
    createdAt: 'now',
    updatedAt: 'now',
    ...over,
  }) as Category;

const term = (id: string, label: string): VocabularyTerm =>
  ({
    id,
    key: label.toLowerCase(),
    labels: { en: label },
    vocabulary: 'genre',
  }) as unknown as VocabularyTerm;

function setup(permissions: string[]) {
  const categories = new Subject<Category[]>();
  localStorage.clear();
  TestBed.configureTestingModule({
    providers: [
      EditorStore,
      { provide: LocaleService, useClass: FakeLocale },
      { provide: CategoriesService, useValue: { list: () => categories } },
      {
        provide: VocabulariesService,
        useValue: {
          list: (v: string) =>
            of(v === 'genre' ? [term('g1', 'Football'), term('g2', 'Tennis')] : []),
        },
      },
      {
        provide: PeopleService,
        useValue: {
          list: () =>
            of<Person[]>([
              { id: 'p2', name: 'Zed' } as Person,
              { id: 'p1', name: 'Ana' } as Person,
            ]),
        },
      },
    ],
  });
  TestBed.inject(SessionStore).signIn({
    userId: 'u1',
    channelId: 'ch12',
    policy: { subjectId: 'u1', permVersion: 1, rules: [{ id: 'r', permissions }] },
  });
  const fixture = TestBed.createComponent(TaxonomyPanel);
  fixture.detectChanges();
  return {
    fixture,
    root: fixture.nativeElement as HTMLElement,
    categories,
    editors: TestBed.inject(EditorStore),
  };
}

const leaves = (root: HTMLElement) =>
  [...root.querySelectorAll('[role=treeitem]')].map((t) => t.textContent?.trim());

describe('TaxonomyPanel', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('each permission reveals its leaves; a leaf opens the view’s ONE tab, shared with Admin', () => {
    const t = setup(['taxonomy:read']);
    expect(leaves(t.root)).toEqual([
      'taxonomyPanel.view.categories',
      'taxonomyPanel.view.vocabularies',
    ]);
    (t.root.querySelector('[data-node="categories"]') as HTMLElement).click();
    t.fixture.detectChanges();
    expect(t.editors.activeTab()).toMatchObject({
      type: 'collection',
      resourceId: 'taxonomy/categories',
    });
    expect(t.root.querySelector('[aria-selected=true]')?.getAttribute('data-node')).toBe(
      'categories',
    );

    TestBed.resetTestingModule();
    expect(leaves(setup(['people:read']).root)).toEqual(['taxonomyPanel.view.people']);
  });

  it('the categories tab is read-only to a reader: the grid, and no New', () => {
    const t = setup(['taxonomy:read']);
    const fixture = TestBed.createComponent(CategoriesCollection);
    fixture.componentRef.setInput('tabId', 'collection:taxonomy/categories');
    fixture.detectChanges();
    t.categories.next([category({})]);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    expect(root.querySelector('tbody')?.textContent).toContain('Sports');
    expect(root.querySelector('button.new')).toBeNull();
  });
});
