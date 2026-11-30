// The People & Taxonomy panel (Studio coverage, 2026-11-30): MAM's classification READ by those
// who use it — categories with their defaults and policies, vocabularies, people.

import { TestBed } from '@angular/core/testing';
import { of, Subject } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { CategoriesService } from '../core/categories.service.ts';
import type { Category, Person, VocabularyTerm } from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PeopleService } from '../core/people.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { VocabulariesService } from '../core/vocabularies.service.ts';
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
  TestBed.configureTestingModule({
    providers: [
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
  return { fixture, root: fixture.nativeElement as HTMLElement, categories };
}

describe('TaxonomyPanel', () => {
  beforeEach(() => TestBed.resetTestingModule());

  it('a reader of the taxonomy sees the tree, and a category’s defaults by their terms', () => {
    const t = setup(['taxonomy:read']);
    expect([...t.root.querySelectorAll('[role=tab]')].map((b) => b.textContent?.trim())).toEqual([
      'taxonomyPanel.view.categories',
      'taxonomyPanel.view.vocabularies',
    ]);
    t.categories.next([
      category({ reviewNeeded: false, defaults: { genre: 'g1', tags: ['match'] } }),
      category({
        id: 'c2',
        key: 'football',
        parentId: 'c1',
        path: '/sports/football/',
        depth: 1,
        labels: { en: 'Football' },
      }),
    ]);
    t.fixture.detectChanges();
    expect([...t.root.querySelectorAll('.tree .name')].map((n) => n.textContent?.trim())).toEqual([
      'Sports',
    ]);
    (t.root.querySelector('.twist') as HTMLButtonElement).click();
    t.fixture.detectChanges();
    expect(t.root.querySelectorAll('.tree .name')).toHaveLength(2);

    (t.root.querySelector('.tree .name') as HTMLButtonElement).click();
    t.fixture.detectChanges();
    const details = [...t.root.querySelectorAll('.details dd')].map((d) => d.textContent?.trim());
    expect(details).toContain('categories.no'); // review not needed
    expect(details).toContain('Football'); // the genre by its term, not its id
    expect(details).toContain('match');
  });

  it('vocabularies list their terms; people:read alone shows the people, by name', () => {
    const t = setup(['taxonomy:read', 'people:read']);
    (t.root.querySelectorAll('[role=tab]')[1] as HTMLButtonElement).click();
    t.fixture.detectChanges();
    expect([...t.root.querySelectorAll('.term .title')].map((e) => e.textContent?.trim())).toEqual([
      'Football',
      'Tennis',
    ]);
    TestBed.resetTestingModule();
    const people = setup(['people:read']);
    expect([...people.root.querySelectorAll('.person')].map((e) => e.textContent?.trim())).toEqual([
      'Ana',
      'Zed',
    ]);
  });
});
