import { TestBed } from '@angular/core/testing';
import { of } from 'rxjs';
import { beforeEach, describe, expect, it } from 'vitest';
import { CategoriesService } from '../core/categories.service.ts';
import type { Category } from '../core/generated/mam.types.ts';
import { LocaleService } from '../core/locale.service.ts';
import { PeopleService } from '../core/people.service.ts';
import { SessionStore } from '../core/session.store.ts';
import { VocabulariesService } from '../core/vocabularies.service.ts';
import { WebSitesStore } from '../core/web-sites.store.ts';
import { channelWritesIn, langsOf } from '../testing/language.ts';
import { EnglishLocale } from '../testing/newsroom.ts';
import { CategoryEditor, draftOf, patchOf } from './category-editor.ts';

const at = '2026-10-09T00:00:00.000Z';
const category = (over: Partial<Category> = {}): Category => ({
  id: 'c1',
  channelId: 'ch12',
  key: 'season-1',
  path: '/drama/the-series/season-1/',
  depth: 3,
  labels: { en: 'Season 1' },
  sortOrder: 0,
  mediaAddable: true,
  version: 4,
  createdBy: 'u1',
  createdAt: at,
  updatedAt: at,
  ...over,
});

describe('the category editor’s PATCH (EP-28.2)', () => {
  it('sends only what changed: a default set is merged, a default emptied is inherited again', () => {
    const before = category({ defaults: { genre: 'drama', supplyType: 'acquired' } });
    const d = draftOf(before);
    d.defaults.genre = 'thriller';
    d.defaults.supplyType = '';
    d.defaults.productionGroup = '  Studio B ';
    expect(patchOf(before, d)).toEqual({
      defaults: { genre: 'thriller', productionGroup: 'Studio B' },
      inherit: ['supplyType'],
    });
  });

  it('a policy is set, or inherited by choosing Inherit — false is a value, not "unset"', () => {
    const before = category({ reviewNeeded: true, keepDuration: 'P30D' });
    const d = draftOf(before);
    expect(d.reviewNeeded).toBe('true');
    d.reviewNeeded = 'false';
    d.keepDuration = '';
    d.defaultExpiry = 'P1Y';
    expect(patchOf(before, d)).toEqual({
      reviewNeeded: false,
      defaultExpiry: 'P1Y',
      inherit: ['keepDuration'],
    });

    const off = draftOf(before);
    off.reviewNeeded = '';
    expect(patchOf(before, off)).toEqual({ inherit: ['reviewNeeded'] });
  });

  it('EP-28.4: a list default is set as chosen, emptied to inherit; tags are typed comma-separated', () => {
    const before = category({ defaults: { subjectIds: ['S1'], tags: ['news'] } });
    const d = draftOf(before);
    expect([d.lists.subjectIds, d.tags]).toEqual([['S1'], 'news']);
    d.lists.subjectIds = [];
    d.lists.classificationIds = ['C1', 'C2'];
    d.tags = ' sport, , live ';
    expect(patchOf(before, d)).toEqual({
      defaults: { classificationIds: ['C1', 'C2'], tags: ['sport', 'live'] },
      inherit: ['subjectIds'],
    });
    const cleared = draftOf(before);
    cleared.tags = '';
    expect(patchOf(before, cleared)).toEqual({ inherit: ['tags'] });
  });

  it('EP-37.2: the EPG fields are set like the policies — "hide" is a value, emptied inherits', () => {
    const before = category({ showInEpg: true, epgTitle: 'The Series' });
    const d = draftOf(before);
    expect([d.showInEpg, d.epgTitle, d.epgDescription]).toEqual(['true', 'The Series', '']);
    d.showInEpg = 'false';
    d.epgTitle = '';
    d.epgDescription = '  A drama in three seasons. ';
    expect(patchOf(before, d)).toEqual({
      showInEpg: false,
      epgDescription: 'A drama in three seasons.',
      inherit: ['epgTitle'],
    });
    const off = draftOf(before);
    off.showInEpg = '';
    expect(patchOf(before, off)).toEqual({ inherit: ['showInEpg'] });
  });

  it('EP-37.3: the web profile — choices set or inherit, typed fields trimmed or emptied to inherit', () => {
    const before = category({
      webState: 'published',
      sendTrigger: 'on-approval',
      webTitle: 'The Series',
      featured: true,
    });
    const d = draftOf(before);
    expect([d.webState, d.sendTrigger, d.featured, d.web.webTitle, d.web.publishEnd]).toEqual([
      'published',
      'on-approval',
      'true',
      'The Series',
      '',
    ]);
    d.sendTrigger = 'manual';
    d.featured = 'false';
    d.webState = '';
    d.web.webTitle = '';
    d.web.publishEnd = ' 2027-12-31T23:59:59Z ';
    expect(patchOf(before, d)).toEqual({
      sendTrigger: 'manual',
      featured: false,
      publishEnd: '2027-12-31T23:59:59Z',
      inherit: ['webState', 'webTitle'],
    });
  });

  it('an untouched draft is no patch at all', () => {
    const before = category({ defaults: { genre: 'drama' }, defaultExpiry: 'P1Y' });
    expect(patchOf(before, draftOf(before))).toEqual({});
  });
});

describe('the category editor’s web site (EP-37.10)', () => {
  it('names a site by its key, and emptying it inherits again', () => {
    const before = category();
    const d = draftOf(before);
    expect(d.web.webTarget).toBe('');
    d.web.webTarget = 'main-site';
    expect(patchOf(before, d)).toEqual({ webTarget: 'main-site' });

    const set = category({ webTarget: 'main-site' });
    const cleared = draftOf(set);
    expect(cleared.web.webTarget).toBe('main-site');
    cleared.web.webTarget = '';
    expect(patchOf(set, cleared)).toEqual({ inherit: ['webTarget'] });
  });
});

describe('the language a category’s media are written in (EP-45.11)', () => {
  beforeEach(() => TestBed.resetTestingModule());

  function setup(node: Category, inherited?: string) {
    TestBed.configureTestingModule({
      providers: [
        { provide: LocaleService, useValue: new EnglishLocale() },
        { provide: VocabulariesService, useValue: { list: () => of([]) } },
        { provide: PeopleService, useValue: { list: () => of([]) } },
        { provide: WebSitesStore, useValue: { sites: () => [], load: () => undefined } },
        {
          provide: CategoriesService,
          useValue: {
            get: () => of(node),
            list: () => of([node]),
            inherited: () =>
              of({
                categoryId: node.id,
                defaults: inherited
                  ? {
                      textLanguage: {
                        value: inherited,
                        from: { categoryId: 'drama', path: '/drama/' },
                      },
                    }
                  : {},
                policies: {},
              }),
          },
        },
      ],
    });
    TestBed.inject(SessionStore).signIn({
      userId: 'u1',
      channelId: 'ch12',
      policy: {
        subjectId: 'u1',
        permVersion: 1,
        rules: [{ id: 'r', permissions: ['taxonomy:admin', 'taxonomy:read'] }],
      },
    });
    channelWritesIn('ar');
    const fixture = TestBed.createComponent(CategoryEditor);
    fixture.componentRef.setInput('categoryId', node.id);
    fixture.componentRef.setInput('tabId', `category:${node.id}`);
    fixture.detectChanges();
    const root = fixture.nativeElement as HTMLElement;
    const select = root.querySelector<HTMLSelectElement>('[name="default-textLanguage"]')!;
    const choose = (tag: string) => {
      select.value = tag;
      select.dispatchEvent(new Event('change'));
      fixture.detectChanges();
    };
    const texts = ['description', 'epgTitle', 'epgDescription', 'webTitle', 'webDescription'];
    const langs = () => [...new Set(langsOf(root, ...texts.map((name) => `[name=${name}]`)))];
    return { select, choose, langs };
  }

  it('is set, or emptied to inherit, as the other defaults are', () => {
    const before = category({ defaults: { textLanguage: 'fa' } });
    const d = draftOf(before);
    expect(d.defaults.textLanguage).toBe('fa');
    d.defaults.textLanguage = 'ar';
    expect(patchOf(before, d)).toEqual({ defaults: { textLanguage: 'ar' } });
    d.defaults.textLanguage = '';
    expect(patchOf(before, d)).toEqual({ inherit: ['textLanguage'] });
  });

  it('is offered by name; what applies while it is empty is said, and from where', () => {
    const t = setup(category(), 'fa');
    expect(t.select.value).toBe('');
    expect(t.select.options[0]!.textContent).toContain('Persian');
    expect(t.select.closest('label')!.textContent).toContain('/drama/');
    expect([...t.select.options].map((o) => o.value)).toContain('en');
  });

  it('the node’s own texts are in it: chosen here, inherited, or the channel’s', () => {
    const t = setup(category(), 'fa');
    expect(t.langs()).toEqual(['fa']);
    t.choose('de');
    expect(t.langs()).toEqual(['de']);
    TestBed.resetTestingModule();
    expect(setup(category()).langs()).toEqual(['ar']);
  });
});
